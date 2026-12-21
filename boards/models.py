"""BoardFlow data model.

A board is a shared, infinite drawing surface. People join through a
membership, which carries their role (owner, editor or viewer).
Everything on a board is a BoardElement in *world coordinates*:
rectangle, ellipse, diamond, line, arrow, freedraw stroke or text.
Each element carries its position, size, rotation angle, colours,
stroke width, opacity and z-order in its JSON payload, plus arrow
bindings (which shape each arrow endpoint is attached to).

Elements are stored with a per-element version counter. Sync is
last-write-wins per element: the newest update the server accepts
wins, and its version is broadcast so clients can order updates.
There is no operational transform - for a whiteboard, two people
moving different elements simply both appear, and two people moving
the same element resolve to whoever wrote last.
"""

import secrets
import string

from django.conf import settings
from django.db import models

JOIN_CODE_ALPHABET = string.ascii_uppercase + string.digits
JOIN_CODE_LENGTH = 8

ELEMENT_TYPES = (
    "rectangle",
    "ellipse",
    "diamond",
    "line",
    "arrow",
    "freedraw",
    "text",
    "codegraph",
    "table",
    "chart",
    "frame",
    "block",
    "stamp",
    "image",
)


def generate_join_code():
    """A short, human-friendly code people can type to join a board."""
    return "".join(secrets.choice(JOIN_CODE_ALPHABET) for _ in range(JOIN_CODE_LENGTH))


class Board(models.Model):
    title = models.CharField(max_length=120)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="owned_boards"
    )
    join_code = models.CharField(
        max_length=JOIN_CODE_LENGTH, unique=True, default=generate_join_code
    )
    # Board background colour, shared by everyone on the board.
    background = models.CharField(max_length=7, default="#ffffff")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at"]

    def __str__(self):
        return self.title

    def membership_for(self, user):
        if not user or not user.is_authenticated:
            return None
        return self.memberships.filter(user=user).first()

    def role_for(self, user):
        membership = self.membership_for(user)
        return membership.role if membership else None

    def can_view(self, user):
        return self.role_for(user) is not None

    def can_draw(self, user):
        return self.role_for(user) in (Membership.Role.OWNER, Membership.Role.EDITOR)

    def is_owner(self, user):
        return bool(user and user.is_authenticated and self.owner_id == user.id)

    def visible_elements(self):
        """Live elements in z-order (drawing order)."""
        return self.elements.filter(is_deleted=False).order_by("z", "id")


class Membership(models.Model):
    class Role(models.TextChoices):
        OWNER = "owner", "Owner"
        EDITOR = "editor", "Editor"
        VIEWER = "viewer", "Viewer"

    board = models.ForeignKey(Board, on_delete=models.CASCADE, related_name="memberships")
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="board_memberships"
    )
    role = models.CharField(max_length=10, choices=Role.choices, default=Role.EDITOR)
    joined_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["joined_at"]
        constraints = [
            models.UniqueConstraint(fields=["board", "user"], name="unique_board_member")
        ]

    def __str__(self):
        return f"{self.user} on {self.board} ({self.role})"


class BoardElement(models.Model):
    """One element of the scene.

    The full element lives in ``data`` as JSON:

        {
          "type": "rectangle" | "ellipse" | "diamond" | "line" |
                  "arrow" | "freedraw" | "text",
          "x": .., "y": ..,            # top-left of unrotated box, world coords
          "width": .., "height": ..,
          "angle": ..,                 # radians, rotation about the centre
          "stroke": "#1f2937",
          "fill": "#ffffff" | "transparent",
          "strokeWidth": 2,
          "opacity": 1.0,
          "points": [[x, y], ...],     # line/arrow/freedraw, relative to x/y
          "widths": [..],              # optional per-point brush widths
          "text": "..", "fontSize": 28,          # text only
          "startBinding": {"elementId": 12, "fx": 0.5, "fy": 0.0} | null,
          "endBinding":   {"elementId": 34, "fx": -0.5, "fy": 0.0} | null
        }

    A binding anchor (fx, fy) is the bound point expressed as a
    fraction of the shape's width/height from its centre, in the
    shape's own unrotated frame. When the shape moves, resizes or
    rotates, the arrow endpoint is recomputed from the anchor, so
    the arrow stays attached - including through rotation.

    ``z`` is a float so bring-forward/send-backward can slot an
    element between neighbours without renumbering the scene.
    ``version`` increments on every accepted update.
    Deletes are soft (``is_deleted``) so a late update for a deleted
    element can be recognised and refused instead of resurrecting it.
    """

    board = models.ForeignKey(Board, on_delete=models.CASCADE, related_name="elements")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="board_elements",
    )
    kind = models.CharField(max_length=12)  # mirrors data["type"]
    data = models.JSONField(default=dict)
    z = models.FloatField(default=0)
    version = models.PositiveIntegerField(default=1)
    is_deleted = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["z", "id"]
        indexes = [models.Index(fields=["board", "is_deleted", "z"])]

    def __str__(self):
        return f"{self.kind} #{self.pk} on {self.board}"

    def to_payload(self):
        payload = dict(self.data)
        payload["id"] = self.pk
        payload["version"] = self.version
        payload["z"] = self.z
        payload["author"] = self.author.username if self.author else None
        return payload


class BoardComment(models.Model):
    """A comment pin on a board, with replies forming a thread.

    The root comment carries the pin position (world coordinates).
    Replies point at the root through ``parent`` and have no pin of
    their own. Viewers may comment and reply even though they cannot
    draw; resolving a thread is allowed for its author, any editor,
    and the board owner.
    """

    board = models.ForeignKey(Board, on_delete=models.CASCADE, related_name="comments")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="board_comments"
    )
    parent = models.ForeignKey(
        "self", on_delete=models.CASCADE, related_name="replies",
        null=True, blank=True,
    )
    x = models.FloatField(default=0)
    y = models.FloatField(default=0)
    body = models.TextField()
    resolved = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["created_at", "id"]
        indexes = [models.Index(fields=["board", "parent", "created_at"], name="boards_boar_board_i_946cb1_idx")]

    def __str__(self):
        return f"Comment by {self.author} on {self.board}"

    def payload(self):
        return {
            "id": self.pk,
            "thread_id": self.parent_id or self.pk,
            "parent_id": self.parent_id,
            "x": self.x,
            "y": self.y,
            "body": self.body,
            "author": self.author.username,
            "resolved": self.resolved,
            "created_at": self.created_at.isoformat(),
        }

    def thread_payload(self):
        data = self.payload()
        data["replies"] = [reply.payload() for reply in self.replies.all()]
        return data
