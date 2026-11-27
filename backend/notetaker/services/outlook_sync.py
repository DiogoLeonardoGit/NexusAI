"""Persist complete calendar snapshots and prepare meetings without starting capture."""

from datetime import timedelta

from django.db import connection, transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework.exceptions import ValidationError

from notetaker.models import AppSetting, CaptureSession, OutlookEvent


def require_schema():
    """Keep the optional integration inactive until its separately approved migration exists."""
    if OutlookEvent._meta.db_table not in connection.introspection.table_names():
        raise ValidationError("A integração Outlook aguarda a criação e aplicação da migration.")


def has_outlook_event(session_id):
    """Preserve Outlook subjects without blocking existing jobs while migration awaits approval."""
    return (
        OutlookEvent._meta.db_table in connection.introspection.table_names()
        and OutlookEvent.objects.filter(session_id=session_id).exists()
    )


def configuration():
    return AppSetting.objects.filter(key="outlook_connection").values_list("value", flat=True).first() or {}


def aware_datetime(value):
    """Require explicit offsets so DST and Graph UTC timestamps share one timeline."""
    try:
        parsed = parse_datetime(value) if isinstance(value, str) else None
    except (ValueError, TypeError):
        parsed = None
    if parsed is None or timezone.is_naive(parsed):
        raise ValidationError("Indica uma data válida com fuso horário.")
    return parsed


def date_range(data):
    start, end = aware_datetime(data.get("start")), aware_datetime(data.get("end"))
    if not start < end or end - start > timedelta(days=120):
        raise ValidationError("O intervalo do calendário deve ter entre 1 e 120 dias.")
    return start, end


@transaction.atomic
def save_configuration(data):
    """Bind cached occurrences to the signed-in account; credentials never enter SQLite."""
    require_schema()
    if not isinstance(data.get("enabled"), bool):
        raise ValidationError("Indica se a ligação está ativa.")
    current = configuration()
    if data["enabled"]:
        account_id, name = data.get("account_id"), data.get("name", "")
        if not isinstance(account_id, str) or not account_id or len(account_id) > 255:
            raise ValidationError("Conta Outlook inválida.")
        if not isinstance(name, str) or len(name) > 255:
            raise ValidationError("Nome da conta inválido.")
        current = {**current, "account_id": account_id, "name": name, "enabled": True}
    else:
        current["enabled"] = False
    AppSetting.objects.update_or_create(key="outlook_connection", defaults={"value": current})
    return current


@transaction.atomic
def sync_events(data):
    """Apply only fully fetched snapshots; missing occurrences become cancelled, never deleted."""
    require_schema()
    config = configuration()
    if not config.get("enabled") or data.get("account_id") != config.get("account_id"):
        raise ValidationError("Liga a conta Outlook antes de sincronizar.")
    start, end = date_range(data)
    events = data.get("events")
    if not isinstance(events, list) or len(events) > 20000:
        raise ValidationError("Lista de eventos inválida.")
    seen = set()
    for item in events:
        if not isinstance(item, dict):
            raise ValidationError("Evento inválido.")
        remote_id, title = item.get("remote_id"), item.get("title")
        if not isinstance(remote_id, str) or not remote_id or len(remote_id) > 1024 or remote_id in seen:
            raise ValidationError("Identificador de evento inválido ou repetido.")
        if not isinstance(title, str) or len(title) > 240:
            raise ValidationError("Título de evento inválido.")
        starts_at, ends_at = aware_datetime(item.get("starts_at")), aware_datetime(item.get("ends_at"))
        if ends_at <= starts_at or starts_at >= end or ends_at <= start:
            raise ValidationError("Horário do evento fora do intervalo sincronizado.")
        if not isinstance(item.get("all_day"), bool) or not isinstance(item.get("cancelled"), bool):
            raise ValidationError("Estado de evento inválido.")
        seen.add(remote_id)
        event, created = OutlookEvent.objects.get_or_create(
            account_id=config["account_id"], remote_id=remote_id,
            defaults={"title": title, "starts_at": starts_at, "ends_at": ends_at},
        )
        old_title = event.title
        rescheduled = not created and (event.starts_at != starts_at or event.cancelled != item["cancelled"] or event.all_day != item["all_day"])
        if rescheduled:
            event.before_notified_at = event.start_notified_at = None
        for field in ("title", "all_day", "cancelled"):
            setattr(event, field, item[field])
        event.starts_at, event.ends_at = starts_at, ends_at
        event.save()
        # Preserve personal edits, but keep an untouched scheduled title in sync.
        if event.session_id:
            prepared = CaptureSession.objects.filter(pk=event.session_id, status=CaptureSession.Status.SCHEDULED)
            prepared.filter(title=old_title).update(title=title)
            prepared.update(started_at=starts_at)
    OutlookEvent.objects.filter(
        account_id=config["account_id"], starts_at__lt=end, ends_at__gt=start,
    ).exclude(remote_id__in=seen).update(cancelled=True)
    config["last_sync_at"] = timezone.now().isoformat()
    AppSetting.objects.update_or_create(key="outlook_connection", defaults={"value": config})
    return config


@transaction.atomic
def prepare_meeting(event_id):
    """Serialize preparation so repeated clicks reuse one meeting and its notes."""
    # The write lock also serializes this operation on SQLite.
    AppSetting.objects.filter(key="outlook_connection").update(updated_at=timezone.now())
    config = configuration()
    event = get_object_or_404(OutlookEvent.objects.select_for_update(), pk=event_id, account_id=config.get("account_id", ""))
    if event.session_id:
        return event.session
    if event.cancelled:
        raise ValidationError("Esta reunião foi cancelada no Outlook.")
    preferred = AppSetting.objects.filter(key="default_language").values_list("value", flat=True).first()
    event.session = CaptureSession.objects.create(
        title=event.title, started_at=event.starts_at, status=CaptureSession.Status.SCHEDULED,
        language=preferred if preferred in CaptureSession.Language.values else CaptureSession.Language.PORTUGUESE,
    )
    event.save(update_fields=["session"])
    return event.session


def due_events():
    """Do not replay stale alerts after a shutdown or emit timed alerts for all-day events."""
    now = timezone.now()
    config = configuration()
    if not config.get("enabled"):
        return OutlookEvent.objects.none()
    return OutlookEvent.objects.filter(account_id=config["account_id"], cancelled=False, all_day=False).filter(
        Q(starts_at__gt=now, starts_at__lte=now + timedelta(minutes=5), before_notified_at__isnull=True)
        | Q(starts_at__lte=now, starts_at__gt=now - timedelta(minutes=5), start_notified_at__isnull=True)
    )
