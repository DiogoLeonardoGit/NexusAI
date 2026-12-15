"""Persist complete calendar snapshots and prepare meetings without starting capture."""

from datetime import timedelta
import html
import re
from urllib.parse import urlsplit

from django.db import connection, transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from django.core.validators import URLValidator
from django.core.exceptions import ValidationError as DjangoValidationError
from rest_framework.exceptions import ValidationError

from notetaker.models import AppSetting, CaptureSession, OutlookEvent, OutlookSeries


NOTIFICATION_MINUTES = (1440, 240, 120, 60, 30, 15, 10, 5, 0)
DEFAULT_NOTIFICATIONS = [5, 0]


def meeting_series(meeting):
    """Prefer the user's local association without rewriting Outlook's series identity."""
    if meeting.recurring_series_id:
        return meeting.recurring_series
    event = getattr(meeting, "outlook_event", None)
    return event.series if event and event.series_id else None


def series_meetings(series):
    return CaptureSession.objects.filter(Q(recurring_series=series) | Q(recurring_series__isnull=True, outlook_event__series=series))


def event_series(event):
    return event.session.recurring_series if event.session_id and event.session.recurring_series_id else event.series


def series_events(series):
    return OutlookEvent.objects.filter(Q(session__recurring_series=series) | Q(session__recurring_series__isnull=True, series=series))


def meeting_location(location, join_url):
    """Recover explicit Teams/Webex links in room names and remove duplicate location text."""
    location = html.unescape(location)
    candidates = re.findall(r'https://[^\s<>";]+', location, flags=re.IGNORECASE)
    for candidate in candidates:
        candidate = candidate.rstrip(".,)]}")
        try:
            parsed = urlsplit(candidate)
            host = (parsed.hostname or "").lower()
            supported = any(host == domain or host.endswith("." + domain) for domain in ("webex.com", "teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"))
            URLValidator(schemes=["https"])(candidate)
        except (ValueError, DjangoValidationError):
            continue
        if supported and not parsed.username and not parsed.password:
            if not join_url:
                join_url = candidate
            location = location.replace(candidate, "")
    parts = [part.strip(" ,;·-\t\r\n") for part in re.split(r"[;·\r\n]+", location)]
    unique = {}
    for part in parts:
        if part:
            unique.setdefault(part.casefold(), part)
    return " · ".join(unique.values()), join_url


def validate_notifications(value):
    """Keep at most two distinct offsets, ordered from earliest to latest."""
    if not isinstance(value, list) or len(value) > 2 or any(type(item) is not int or item not in NOTIFICATION_MINUTES for item in value) or len(set(value)) != len(value):
        raise ValidationError("Escolhe até dois avisos distintos nos intervalos disponíveis.")
    return sorted(value, reverse=True)


def notification_offsets(event):
    if event.notification_minutes is not None:
        return event.notification_minutes
    series = event_series(event)
    if series and series.notification_minutes is not None:
        return series.notification_minutes
    return DEFAULT_NOTIFICATIONS


def event_available(event):
    return not event.cancelled and event.details.get("response") != "declined" and not (event.series_id and event.series.unavailable)


def event_details(value):
    """Accept only the small read-only Graph metadata contract, never HTML or tokens."""
    if not isinstance(value, dict):
        raise ValidationError("Detalhes Outlook inválidos.")
    ical_uid = value.get("ical_uid", "")
    if not isinstance(ical_uid, str) or len(ical_uid) > 1024:
        raise ValidationError("Identificador iCalendar inválido.")
    response = value.get("response", "none")
    responses = {"none", "organizer", "tentativelyAccepted", "accepted", "declined", "notResponded"}
    if not isinstance(response, str) or response not in responses:
        raise ValidationError("Resposta Outlook inválida.")
    people = value.get("attendees", [])
    if not isinstance(people, list) or len(people) > 500:
        raise ValidationError("Participantes Outlook inválidos.")
    def person(item):
        if not isinstance(item, dict):
            raise ValidationError("Participante Outlook inválido.")
        result = {key: item.get(key, "") for key in ("name", "email", "type", "response")}
        if any(not isinstance(text, str) or len(text) > 320 for text in result.values()):
            raise ValidationError("Participante Outlook inválido.")
        return result
    location, join_url = value.get("location", ""), value.get("join_url", "")
    if not isinstance(location, str) or len(location) > 1000 or not isinstance(join_url, str) or len(join_url) > 2048:
        raise ValidationError("Local ou ligação da reunião inválidos.")
    if join_url:
        try:
            URLValidator(schemes=["https"])(join_url)
        except DjangoValidationError:
            raise ValidationError("Ligação da reunião inválida.")
    location, join_url = meeting_location(location, join_url)
    return {"ical_uid": ical_uid, "response": response, "organizer": person(value.get("organizer", {})), "attendees": [person(item) for item in people], "location": location, "join_url": join_url}


def require_schema():
    """Keep the optional integration inactive until its separately approved migration exists."""
    tables = connection.introspection.table_names()
    if OutlookEvent._meta.db_table not in tables or OutlookSeries._meta.db_table not in tables:
        raise ValidationError("A integração Outlook requer a atualização da base de dados. Instala a versão com a migration aplicada.")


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


def replaced_event(account_id, item, snapshot):
    """Reuse only a uniquely identified occurrence whose old ID left the snapshot."""
    # Never take notes from another account or an event still present in Outlook.
    candidates = OutlookEvent.objects.select_for_update().filter(account_id=account_id).exclude(
        remote_id__in=[entry["remote_id"] for entry in snapshot],
    )
    details = item["details"]
    uid = details["ical_uid"]
    if uid:
        if sum(entry["details"]["ical_uid"] == uid for entry in snapshot) != 1:
            return None
        matches = list(candidates.filter(details__ical_uid=uid)[:2])
        if matches:
            return matches[0] if len(matches) == 1 else None

    # Older caches have no UID: only bridge a pending-to-accepted transition
    # with a unique, exact schedule/title/organizer match, never a conflicting UID.
    organizer = details["organizer"]["email"].strip().casefold()
    if details["response"] != "accepted" or not organizer:
        return None
    fields = ("title", "starts_at", "ends_at", "all_day")
    incoming_matches = [
        entry for entry in snapshot
        if all(entry[field] == item[field] for field in fields)
        and entry["details"]["organizer"]["email"].strip().casefold() == organizer
    ]
    if len(incoming_matches) != 1:
        return None
    matches = []
    for candidate in candidates.filter(**{field: item[field] for field in fields}):
        previous = candidate.details
        if previous.get("ical_uid") or previous.get("response") not in {"none", "notResponded", "tentativelyAccepted"}:
            continue
        if previous.get("organizer", {}).get("email", "").strip().casefold() != organizer:
            continue
        if previous.get("join_url") and details["join_url"] and previous["join_url"] != details["join_url"]:
            continue
        matches.append(candidate)
        if len(matches) > 1:
            return None
    return matches[0] if matches else None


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
    series_states = data.get("series", [])
    if not isinstance(series_states, list) or len(series_states) > 20000:
        raise ValidationError("Lista de séries inválida.")
    series_by_id = {}
    for item in series_states:
        if not isinstance(item, dict) or not isinstance(item.get("remote_id"), str) or not item["remote_id"] or len(item["remote_id"]) > 1024 or not isinstance(item.get("unavailable"), bool):
            raise ValidationError("Série Outlook inválida.")
        title = item.get("title", "")
        if not isinstance(title, str) or len(title) > 240 or item["remote_id"] in series_by_id:
            raise ValidationError("Série Outlook inválida ou repetida.")
        defaults = {"unavailable": item["unavailable"]}
        if title:
            defaults["title"] = title
        series, _ = OutlookSeries.objects.update_or_create(account_id=config["account_id"], remote_id=item["remote_id"], defaults=defaults)
        series_by_id[item["remote_id"]] = series
    seen = set()
    snapshot = []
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
        series_id = item.get("series_id")
        if series_id is not None and (not isinstance(series_id, str) or series_id not in series_by_id):
            raise ValidationError("A série da ocorrência não foi consultada.")
        details = event_details(item.get("details", {}))
        snapshot.append({**item, "starts_at": starts_at, "ends_at": ends_at, "details": details})
    for item in snapshot:
        remote_id, title = item["remote_id"], item["title"]
        starts_at, ends_at, details = item["starts_at"], item["ends_at"], item["details"]
        series_id = item.get("series_id")
        event = OutlookEvent.objects.select_for_update().filter(account_id=config["account_id"], remote_id=remote_id).first()
        if event is None:
            event = replaced_event(config["account_id"], item, snapshot)
        created = event is None
        if created:
            event = OutlookEvent(account_id=config["account_id"], remote_id=remote_id, title=title, starts_at=starts_at, ends_at=ends_at)
        else:
            # Keep the local event/session IDs, personal notes and reminder settings.
            event.remote_id = remote_id
            if not details["ical_uid"]:
                details["ical_uid"] = event.details.get("ical_uid", "")
        old_title = event.title
        rescheduled = not created and (event.starts_at != starts_at or event.cancelled != item["cancelled"] or event.all_day != item["all_day"])
        if rescheduled:
            event.before_notified_at = event.start_notified_at = None
        for field in ("title", "all_day", "cancelled"):
            setattr(event, field, item[field])
        event.series = series_by_id.get(series_id)
        event.details = details
        event.starts_at, event.ends_at = starts_at, ends_at
        event.save()
        # Preserve personal edits, but keep an untouched scheduled title in sync.
        if event.session_id:
            prepared = CaptureSession.objects.filter(pk=event.session_id, status=CaptureSession.Status.SCHEDULED)
            prepared.filter(title=old_title).update(title=title)
            prepared.update(started_at=starts_at)
            series = event_series(event)
            if series and series.organization_configured:
                CaptureSession.objects.filter(pk=event.session_id).update(project_id=series.project_id)
                event.session.tags.set(series.tags.all())
    OutlookEvent.objects.filter(
        account_id=config["account_id"], starts_at__lt=end, ends_at__gt=start,
    ).exclude(remote_id__in=seen).update(cancelled=True)
    config["last_sync_at"] = timezone.now().isoformat()
    AppSetting.objects.update_or_create(key="outlook_connection", defaults={"value": config})
    return config


def automatic_meeting_candidates(platform):
    """Resolve cached invitations by platform/time; leave overlapping candidates for user choice."""
    if platform not in {"teams", "webex"}:
        raise ValidationError("Plataforma de reunião inválida.")
    config = configuration()
    if not config.get("enabled") or not config.get("account_id"):
        return []
    require_schema()
    now = timezone.now()
    events = OutlookEvent.objects.select_related("series", "session").filter(
        account_id=config["account_id"], cancelled=False, all_day=False,
        starts_at__lte=now + timedelta(minutes=10), ends_at__gt=now,
    ).filter(Q(session__isnull=True) | Q(session__status=CaptureSession.Status.SCHEDULED)).order_by("starts_at", "pk")
    candidates = []
    for event in events:
        if not event_available(event):
            continue
        details = event.details or {}
        host = (urlsplit(details.get("join_url", "")).hostname or "").lower()
        domains = ("teams.microsoft.com", "teams.live.com", "teams.microsoft.us", "teams.cloud.microsoft") if platform == "teams" else ("webex.com",)
        matches_link = any(host == domain or host.endswith("." + domain) for domain in domains)
        # Some invitations expose only a provider name in their room/location.
        matches_location = not host and re.search(r"\bteams\b" if platform == "teams" else r"\bwebex\b", details.get("location", ""), re.IGNORECASE)
        if matches_link or matches_location:
            candidates.append(event)
    return candidates


@transaction.atomic
def prepare_meeting(event_id):
    """Serialize preparation so repeated clicks reuse one meeting and its notes."""
    # The write lock also serializes this operation on SQLite.
    AppSetting.objects.filter(key="outlook_connection").update(updated_at=timezone.now())
    config = configuration()
    event = get_object_or_404(OutlookEvent.objects.select_for_update(), pk=event_id, account_id=config.get("account_id", ""))
    if event.session_id:
        return event.session
    if not event_available(event):
        raise ValidationError("Esta reunião foi cancelada, removida ou recusada no Outlook.")
    preferred = AppSetting.objects.filter(key="default_language").values_list("value", flat=True).first()
    event.session = CaptureSession.objects.create(
        title=event.title, started_at=event.starts_at, status=CaptureSession.Status.SCHEDULED,
        language=preferred if preferred in CaptureSession.Language.values else CaptureSession.Language.PORTUGUESE,
    )
    if event.series_id and event.series.organization_configured:
        event.session.project_id = event.series.project_id
        event.session.save(update_fields=["project"])
        event.session.tags.set(event.series.tags.all())
    event.save(update_fields=["session"])
    return event.session


def due_events():
    """Bound reminder scanning to configured offsets and a short delivery grace period."""
    now = timezone.now()
    config = configuration()
    if not config.get("enabled"):
        return OutlookEvent.objects.none()
    return OutlookEvent.objects.select_related("series").filter(account_id=config["account_id"], cancelled=False, all_day=False, starts_at__gt=now - timedelta(minutes=5), starts_at__lte=now + timedelta(days=1)).filter(Q(series__isnull=True) | Q(series__unavailable=False))


def due_alerts(event, now=None):
    """Use two durable slots; never replay a missed day/hour reminder at meeting start."""
    if not event_available(event) or event.all_day:
        return []
    now = now or timezone.now()
    result = []
    for stage, minutes in zip(("before", "start"), notification_offsets(event)):
        trigger = event.starts_at - timedelta(minutes=minutes)
        deadline = min(trigger + timedelta(minutes=5), event.starts_at) if minutes else trigger + timedelta(minutes=5)
        if trigger <= now < deadline and getattr(event, f"{stage}_notified_at") is None:
            result.append({"stage": stage, "minutes": minutes})
    return result


@transaction.atomic
def set_notifications(event_id, data):
    """Persist local per-occurrence or series reminders without contacting Microsoft."""
    AppSetting.objects.filter(key="outlook_connection").update(updated_at=timezone.now())
    config = configuration()
    event = get_object_or_404(OutlookEvent.objects.select_related("series"), pk=event_id, account_id=config.get("account_id", ""))
    minutes = validate_notifications(data.get("minutes"))
    scope = data.get("scope", "occurrence")
    series = event_series(event)
    if not isinstance(scope, str) or scope not in {"occurrence", "series"} or (scope == "series" and not series):
        raise ValidationError("Âmbito de avisos inválido.")
    if scope == "series":
        occurrences = list(series_events(series).select_related("series", "session__recurring_series"))
        changed_ids = [occurrence.pk for occurrence in occurrences if notification_offsets(occurrence) != minutes]
        series.notification_minutes = minutes
        series.save(update_fields=["notification_minutes"])
        series_events(series).update(notification_minutes=None)
        series_events(series).filter(pk__in=changed_ids).update(before_notified_at=None, start_notified_at=None)
    else:
        changed = notification_offsets(event) != minutes
        event.notification_minutes = minutes
        if changed:
            event.before_notified_at = event.start_notified_at = None
        event.save(update_fields=["notification_minutes", "before_notified_at", "start_notified_at"])
    event.refresh_from_db()
    return event
