from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException

from servidor.tribo_gpu import TelemetryError, snapshot

router = APIRouter()


@router.get('/telemetria')
def telemetry():
    try:
        data = snapshot()
    except TelemetryError as error:
        raise HTTPException(503, str(error)) from error
    return {**data, 'sampled_at': datetime.now(timezone.utc).isoformat()}
