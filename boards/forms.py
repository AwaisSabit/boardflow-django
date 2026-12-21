from django import forms
from django.contrib.auth.forms import UserCreationForm

from .board_templates import TEMPLATE_CHOICES
from .models import Board, Membership


class RegisterForm(UserCreationForm):
    class Meta(UserCreationForm.Meta):
        fields = ("username",)


class BoardForm(forms.ModelForm):
    class Meta:
        model = Board
        fields = ("title",)
        widgets = {
            "title": forms.TextInput(
                attrs={"placeholder": "For example: Maths lesson, Sprint planning"}
            )
        }


class JoinBoardForm(forms.Form):
    code = forms.CharField(
        label="Join code",
        max_length=16,
        widget=forms.TextInput(attrs={"placeholder": "For example: K7QX2M9P"}),
    )

    def clean_code(self):
        return self.cleaned_data["code"].strip().upper()


class InviteMemberForm(forms.Form):
    username = forms.CharField(
        label="Username",
        max_length=150,
        widget=forms.TextInput(attrs={"placeholder": "Their BoardFlow username"}),
    )
    role = forms.ChoiceField(
        choices=[
            (Membership.Role.EDITOR, "Editor - can draw"),
            (Membership.Role.VIEWER, "Viewer - can watch only"),
        ]
    )


class CreateBoardForm(BoardForm):
    template = forms.ChoiceField(
        label="Start from",
        choices=TEMPLATE_CHOICES,
        initial="blank",
        required=False,
        help_text="Templates add real editable elements to the new board.",
    )

    def clean_template(self):
        return self.cleaned_data.get("template") or "blank"
