from fastapi import HTTPException

NOT_FOUND_DETAIL = "No encontramos lo que buscas. Actualiza la página e intenta de nuevo."
FORBIDDEN_DETAIL = "Tu cuenta no tiene permiso para esto. Pídeselo al dueño del negocio."


def not_found(detail: str = NOT_FOUND_DETAIL) -> HTTPException:
    return HTTPException(status_code=404, detail=detail)


def unauthorized(detail: str = "Tu sesión terminó. Inicia sesión de nuevo.") -> HTTPException:
    return HTTPException(status_code=401, detail=detail)


def forbidden(detail: str = FORBIDDEN_DETAIL) -> HTTPException:
    return HTTPException(status_code=403, detail=detail)


def payment_required(detail: str | dict = "Payment required") -> HTTPException:
    return HTTPException(status_code=402, detail=detail)


def bad_request(detail: str) -> HTTPException:
    return HTTPException(status_code=400, detail=detail)


def conflict(detail: str) -> HTTPException:
    return HTTPException(status_code=409, detail=detail)
