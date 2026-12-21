import json

from django.contrib import messages
from django.contrib.auth import get_user_model, login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.views import LoginView, LogoutView
from django.db.models import Count
from django.http import Http404, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from .code_runner import run_code
from .board_templates import apply_template
from .forms import BoardForm, CreateBoardForm, InviteMemberForm, JoinBoardForm, RegisterForm
from .models import Board, BoardComment, BoardElement, Membership

User = get_user_model()


def healthz(request):
    return JsonResponse({"status": "ok", "version": "1.0.0"})


def register(request):
    if request.user.is_authenticated:
        return redirect("home")
    form = RegisterForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        user = form.save()
        login(request, user)
        messages.success(request, f"Welcome to BoardFlow, {user.username}.")
        return redirect("home")
    return render(request, "boards/register.html", {"form": form})


class BoardLoginView(LoginView):
    template_name = "boards/login.html"


class BoardLogoutView(LogoutView):
    pass


@login_required
def home(request):
    query = request.GET.get("q", "").strip()
    memberships = (
        Membership.objects.filter(user=request.user)
        .select_related("board", "board__owner")
        .annotate(member_count=Count("board__memberships", distinct=True))
        .order_by("-board__updated_at")
    )
    if query:
        memberships = memberships.filter(board__title__icontains=query)
    create_form = CreateBoardForm()
    join_form = JoinBoardForm()
    return render(
        request,
        "boards/home.html",
        {
            "memberships": memberships,
            "create_form": create_form,
            "join_form": join_form,
            "query": query,
        },
    )


@login_required
@require_POST
def create_board(request):
    form = CreateBoardForm(request.POST)
    if form.is_valid():
        board = form.save(commit=False)
        board.owner = request.user
        board.save()
        Membership.objects.create(
            board=board, user=request.user, role=Membership.Role.OWNER
        )
        apply_template(board, form.cleaned_data["template"], request.user)
        messages.success(request, f"Board '{board.title}' created.")
        return redirect("board_detail", board_id=board.pk)
    messages.error(request, "Give the board a title and choose a template.")
    return redirect("home")


@login_required
@require_POST
def duplicate_board(request, board_id):
    """Copy a board's elements into a new board owned by the copier.

    Any member may duplicate a board they can see. Elements (with
    arrow bindings and chart table references remapped) and the
    background are copied; members are not - the copy starts with
    only the copier as owner, with a fresh join code.
    """
    board, _membership = _member_board_or_404(request, board_id)
    title = f"Copy of {board.title}"[:120]
    copy = Board.objects.create(
        title=title, owner=request.user, background=board.background
    )
    Membership.objects.create(
        board=copy, user=request.user, role=Membership.Role.OWNER
    )
    id_map = {}
    created = []
    for element in board.visible_elements():
        row = BoardElement.objects.create(
            board=copy,
            author=request.user,
            kind=element.kind,
            data=dict(element.data),
            z=element.z,
        )
        id_map[element.pk] = row.pk
        created.append(row)
    for row in created:
        data = dict(row.data)
        changed = False
        for key in ("startBinding", "endBinding"):
            binding = data.get(key)
            if binding and binding.get("elementId") in id_map:
                data[key] = dict(binding, elementId=id_map[binding["elementId"]])
                changed = True
        if data.get("tableId") in id_map:
            data["tableId"] = id_map[data["tableId"]]
            changed = True
        if changed:
            row.data = data
            row.save(update_fields=["data"])
    comment_map = {}
    for comment in board.comments.filter(parent__isnull=True).order_by("created_at", "id"):
        row = BoardComment.objects.create(
            board=copy, author=request.user, x=comment.x, y=comment.y,
            body=comment.body, resolved=comment.resolved,
        )
        comment_map[comment.pk] = row
    for reply in board.comments.filter(parent__isnull=False).order_by("created_at", "id"):
        root = comment_map.get(reply.parent_id)
        if root is not None:
            BoardComment.objects.create(
                board=copy, author=request.user, parent=root,
                x=root.x, y=root.y, body=reply.body,
            )
    messages.success(
        request,
        f"Board duplicated as '{copy.title}'. Members were not copied.",
    )
    return redirect("board_detail", board_id=copy.pk)


@login_required
@require_POST
def join_board(request):
    form = JoinBoardForm(request.POST)
    if form.is_valid():
        board = Board.objects.filter(join_code=form.cleaned_data["code"]).first()
        if board is None:
            messages.error(request, "No board found with that join code.")
            return redirect("home")
        membership, created = Membership.objects.get_or_create(
            board=board,
            user=request.user,
            defaults={"role": Membership.Role.EDITOR},
        )
        if created:
            messages.success(request, f"You joined '{board.title}' as an editor.")
        else:
            messages.info(request, f"You are already a member of '{board.title}'.")
        return redirect("board_detail", board_id=board.pk)
    messages.error(request, "Enter a join code.")
    return redirect("home")


def _member_board_or_404(request, board_id):
    """Return (board, membership); non-members get a plain 404.

    A 404 (rather than 403) avoids confirming that a board exists to
    people who are not on it.
    """
    board = get_object_or_404(Board, pk=board_id)
    membership = board.membership_for(request.user)
    if membership is None:
        raise Http404("Board not found.")
    return board, membership


@login_required
def board_detail(request, board_id):
    board, membership = _member_board_or_404(request, board_id)
    elements = [element.to_payload() for element in board.visible_elements()]
    members = board.memberships.select_related("user").order_by("joined_at")
    return render(
        request,
        "boards/board.html",
        {
            "board": board,
            "membership": membership,
            "members": members,
            "elements_json": json.dumps(elements),
            "background": board.background,
            "can_draw": board.can_draw(request.user),
            "is_owner": board.is_owner(request.user),
            "invite_form": InviteMemberForm(),
        },
    )


@login_required
@require_POST
def rename_board(request, board_id):
    board, _ = _member_board_or_404(request, board_id)
    if not board.is_owner(request.user):
        messages.error(request, "Only the board owner can rename the board.")
        return redirect("board_detail", board_id=board.pk)
    form = BoardForm(request.POST, instance=board)
    if form.is_valid():
        form.save()
        messages.success(request, "Board renamed.")
    else:
        messages.error(request, "Give the board a title.")
    return redirect("board_detail", board_id=board.pk)


@login_required
@require_POST
def delete_board(request, board_id):
    board, _ = _member_board_or_404(request, board_id)
    if not board.is_owner(request.user):
        messages.error(request, "Only the board owner can delete the board.")
        return redirect("board_detail", board_id=board.pk)
    title = board.title
    board.delete()
    messages.success(request, f"Board '{title}' deleted.")
    return redirect("home")


@login_required
@require_POST
def invite_member(request, board_id):
    board, _ = _member_board_or_404(request, board_id)
    if not board.is_owner(request.user):
        messages.error(request, "Only the board owner can invite members.")
        return redirect("board_detail", board_id=board.pk)
    form = InviteMemberForm(request.POST)
    if not form.is_valid():
        messages.error(request, "Enter a username and choose a role.")
        return redirect("board_detail", board_id=board.pk)
    username = form.cleaned_data["username"].strip()
    invitee = User.objects.filter(username__iexact=username).first()
    if invitee is None:
        messages.error(request, f"No user named '{username}' yet. Ask them to register first.")
        return redirect("board_detail", board_id=board.pk)
    if invitee.id == board.owner_id:
        messages.info(request, "The owner is already on the board.")
        return redirect("board_detail", board_id=board.pk)
    membership, created = Membership.objects.get_or_create(
        board=board, user=invitee, defaults={"role": form.cleaned_data["role"]}
    )
    if created:
        messages.success(
            request, f"{invitee.username} added as {membership.get_role_display().lower()}."
        )
    else:
        messages.info(request, f"{invitee.username} is already a member.")
    return redirect("board_detail", board_id=board.pk)


@login_required
@require_POST
def change_role(request, board_id, membership_id):
    board, _ = _member_board_or_404(request, board_id)
    if not board.is_owner(request.user):
        messages.error(request, "Only the board owner can change roles.")
        return redirect("board_detail", board_id=board.pk)
    membership = get_object_or_404(Membership, pk=membership_id, board=board)
    role = request.POST.get("role")
    if membership.user_id == board.owner_id:
        messages.error(request, "The owner's role cannot be changed.")
    elif role in (Membership.Role.EDITOR, Membership.Role.VIEWER):
        membership.role = role
        membership.save(update_fields=["role"])
        messages.success(
            request,
            f"{membership.user.username} is now a {membership.get_role_display().lower()}.",
        )
    else:
        messages.error(request, "Choose editor or viewer.")
    return redirect("board_detail", board_id=board.pk)


@login_required
@require_POST
def remove_member(request, board_id, membership_id):
    board, _ = _member_board_or_404(request, board_id)
    if not board.is_owner(request.user):
        messages.error(request, "Only the board owner can remove members.")
        return redirect("board_detail", board_id=board.pk)
    membership = get_object_or_404(Membership, pk=membership_id, board=board)
    if membership.user_id == board.owner_id:
        messages.error(request, "The owner cannot be removed from their own board.")
        return redirect("board_detail", board_id=board.pk)
    username = membership.user.username
    membership.delete()
    messages.success(request, f"{username} removed from the board.")
    return redirect("board_detail", board_id=board.pk)


@login_required
@require_POST
def leave_board(request, board_id):
    board, membership = _member_board_or_404(request, board_id)
    if board.is_owner(request.user):
        messages.error(
            request, "The owner cannot leave. Delete the board instead if it is finished."
        )
        return redirect("board_detail", board_id=board.pk)
    membership.delete()
    messages.success(request, f"You left '{board.title}'.")
    return redirect("home")


@login_required
@require_POST
def run_board_code(request, board_id):
    """Run Python chart code for a code-graph element.

    Editors and the owner may run code; viewers may not. The result
    (PNG data URL, stdout, error) is returned as JSON; the client
    then saves it into the element over the board socket so every
    collaborator sees the updated chart.
    """
    board, _ = _member_board_or_404(request, board_id)
    if not board.can_draw(request.user):
        return JsonResponse(
            {"error": "Viewers cannot run code on this board."}, status=403
        )
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return JsonResponse({"error": "Send JSON with a code field."}, status=400)
    result = run_code(
        payload.get("code", ""),
        width_px=payload.get("width", 720),
        height_px=payload.get("height", 480),
    )
    return JsonResponse(result)
