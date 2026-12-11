import logging
from time import perf_counter

from django.conf import settings
from django.http import JsonResponse


class LocalOnlyMiddleware:
    """Reject non-loopback clients and require Electron's ephemeral token."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        remote = request.META.get("REMOTE_ADDR", "")
        if remote not in {"127.0.0.1", "::1"}:
            return JsonResponse({"detail": "Local access only."}, status=403)
        if request.path != "/api/health/":
            supplied = request.headers.get("X-Local-Token", "")
            if not supplied or supplied != settings.LOCAL_API_TOKEN:
                return JsonResponse({"detail": "Invalid local token."}, status=401)
        started = perf_counter()
        response = self.get_response(request)
        elapsed = (perf_counter() - started) * 1000
        response.headers["Server-Timing"] = f"local;dur={elapsed:.1f}"
        if elapsed >= 1000:
            # Route patterns omit queries, request bodies and credentials.
            route = getattr(request.resolver_match, "route", "unresolved")
            logging.getLogger(__name__).info("Slow local request: %s %s %s %.0fms", request.method, route, response.status_code, elapsed)
        return response
