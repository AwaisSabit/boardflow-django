from django.urls import path

from . import views

urlpatterns = [
    path("healthz/", views.healthz, name="healthz"),
    path("register/", views.register, name="register"),
    path("login/", views.BoardLoginView.as_view(), name="login"),
    path("logout/", views.BoardLogoutView.as_view(), name="logout"),
    path("", views.home, name="home"),
    path("boards/create/", views.create_board, name="create_board"),
    path("boards/join/", views.join_board, name="join_board"),
    path("boards/<int:board_id>/duplicate/", views.duplicate_board, name="duplicate_board"),
    path("boards/<int:board_id>/", views.board_detail, name="board_detail"),
    path("boards/<int:board_id>/rename/", views.rename_board, name="rename_board"),
    path("boards/<int:board_id>/delete/", views.delete_board, name="delete_board"),
    path("boards/<int:board_id>/invite/", views.invite_member, name="invite_member"),
    path(
        "boards/<int:board_id>/members/<int:membership_id>/role/",
        views.change_role,
        name="change_role",
    ),
    path(
        "boards/<int:board_id>/members/<int:membership_id>/remove/",
        views.remove_member,
        name="remove_member",
    ),
    path("boards/<int:board_id>/leave/", views.leave_board, name="leave_board"),
    path("boards/<int:board_id>/run-code/", views.run_board_code, name="run_board_code"),
]
