from django.contrib import admin

from .models import Board, BoardComment, BoardElement, Membership


class MembershipInline(admin.TabularInline):
    model = Membership
    extra = 0
    autocomplete_fields = ["user"]


@admin.register(Board)
class BoardAdmin(admin.ModelAdmin):
    list_display = ["title", "owner", "join_code", "created_at", "updated_at"]
    search_fields = ["title", "join_code", "owner__username"]
    inlines = [MembershipInline]


@admin.register(Membership)
class MembershipAdmin(admin.ModelAdmin):
    list_display = ["user", "board", "role", "joined_at"]
    list_filter = ["role"]
    search_fields = ["user__username", "board__title"]


@admin.register(BoardElement)
class BoardElementAdmin(admin.ModelAdmin):
    list_display = ["id", "board", "kind", "author", "is_deleted", "created_at"]
    list_filter = ["kind", "is_deleted"]
    search_fields = ["board__title", "author__username"]


@admin.register(BoardComment)
class BoardCommentAdmin(admin.ModelAdmin):
    list_display = ["id", "board", "author", "parent", "resolved", "created_at"]
    list_filter = ["resolved"]
    search_fields = ["board__title", "author__username", "body"]
