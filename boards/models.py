"""BoardFlow data model.

A board is a shared drawing surface. People join a board through a
membership, which carries their role (owner, editor or viewer).
Everything drawn on a board is a BoardElement: a pen stroke, a shape
or a text label. Elements are stored in drawing order and replayed
in that order when someone opens the board, so late joiners see the
full picture.

Coordinates live in a fixed logical space (BOARD_WIDTH x
BOARD_HEIGHT). Every screen scales that space to fit, so a stroke
drawn on a phone lands in the same place on a desktop.
"""

import secrets
import string

from django.conf import settings
from django.db import models
from django.utils import timezone

BOARD_WIDTH = 1600
BOARD_HEIGHT = 1000

JOIN_CODE_ALPHABET = string.ascii_uppercase + string.digits
JOIN_CODE_LENGTH = 8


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
        """Elements in drawing order, excluding undone ones."""
        return self.elements.filter(is_deleted=False).order_by("id")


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
    """One drawn thing: a stroke, a shape or a text label.

    The drawing payload lives in ``data`` as JSON:

    - stroke: {"points": [[x, y], ...], "colour": "#1f2937", "width": 4,
               "eraser": false}
    - shape:  {"shape": "line"|"rectangle"|"circle", "x1": .., "y1": ..,
               "x2": .., "y2": .., "colour": .., "width": ..}
    - text:   {"x": .., "y": .., "text": "Label", "colour": .., "size": 28}

    Undo is a soft delete (``is_deleted`` plus ``undone_at``) so redo
    can bring the element back exactly where it was.
    """

    class Kind(models.TextChoices):
        STROKE = "stroke", "Stroke"
        SHAPE = "shape", "Shape"
        TEXT = "text", "Text"

    board = models.ForeignKey(Board, on_delete=models.CASCADE, related_name="elements")
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="board_elements",
    )
    kind = models.CharField(max_length=10, choices=Kind.choices)
    data = models.JSONField(default=dict)
    is_deleted = models.BooleanField(default=False)
    undone_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
        indexes = [models.Index(fields=["board", "is_deleted", "id"])]

    def __str__(self):
        return f"{self.kind} #{self.pk} on {self.board}"

    def to_payload(self):
        return {
            "id": self.pk,
            "kind": self.kind,
            "data": self.data,
            "author": self.author.username if self.author else None,
        }

    def undo(self):
        self.is_deleted = True
        self.undone_at = timezone.now()
        self.save(update_fields=["is_deleted", "undone_at"])

    def redo(self):
        self.is_deleted = False
        self.undone_at = None
        self.save(update_fields=["is_deleted", "undone_at"])
