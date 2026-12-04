"""Local HTTP interface for the saved environmental-risk predictor.

Run from ``environmental-risk`` with ``uvicorn pig_risk.api:app``.
The model is loaded once at startup; requests never trigger model training.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from .presentation import PERCENT_KIND, PERCENT_MEANING, add_risk_presentation


LOGGER = logging.getLogger(__name__)
DEFAULT_MODEL_PATH = Path(__file__).resolve().parents[1] / "artifacts" / "selected_model.json"


class BarnConditions(BaseModel):
    """Observed conditions; omitted animal context stays unknown."""

    model_config = ConfigDict(
        extra="forbid",
        allow_inf_nan=False,
        json_schema_extra={
            "examples": [
                {
                    "temperature_c": 33.0,
                    "humidity_pct": 86.0,
                    "co2_ppm": 3200.0,
                    "age_days": 100.0,
                    "weight_kg": 60.0,
                    "floor_wet": False,
                    "adverse_hours": 3.0,
                },
                {"temperature_c": 29.0, "humidity_pct": 80.0, "co2_ppm": 650.0},
            ]
        },
    )

    temperature_c: float = Field(ge=-10, le=60, strict=True, description="Nhiệt độ chuồng, °C.")
    humidity_pct: float = Field(ge=0, le=100, strict=True, description="Độ ẩm tương đối, %RH.")
    co2_ppm: float = Field(ge=250, le=10000, strict=True, description="Nồng độ CO₂, ppm.")
    age_days: float | None = Field(
        default=None, ge=0, le=3650, strict=True, description="Tuổi lợn theo ngày; bỏ trống nếu chưa biết."
    )
    weight_kg: float | None = Field(
        default=None, gt=0, le=500, strict=True, description="Khối lượng lợn, kg; bỏ trống nếu chưa biết."
    )
    floor_wet: StrictBool | None = Field(
        default=None, description="Nền ướt hay không; null khi chưa ghi nhận."
    )
    adverse_hours: float | None = Field(
        default=None,
        ge=0,
        le=8760,
        strict=True,
        description="Số giờ môi trường bất lợi kéo dài; null khi chưa ghi nhận.",
    )


def create_app(model_path: str | Path | None = None, *, predictor: Any = None) -> FastAPI:
    """Build the API; ``predictor`` injection supports lightweight integration tests."""

    selected_path = Path(model_path or os.environ.get("PIG_RISK_MODEL_PATH", DEFAULT_MODEL_PATH))

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        application.state.predictor = predictor
        application.state.model_error = None
        if predictor is None:
            if not selected_path.is_file():
                application.state.model_error = "model_not_found"
            else:
                try:
                    from .model import load_predictor

                    application.state.predictor = load_predictor(selected_path)
                except Exception:
                    LOGGER.exception("Could not load the environmental-risk model")
                    application.state.model_error = "model_load_failed"
        yield
        application.state.predictor = None

    application = FastAPI(
        title="Pig Barn Environmental Risk API",
        version="1.1.0",
        description=(
            "Dự đoán các mức nguy cơ môi trường liên quan đến APP, PED, E. coli và stress nhiệt. "
            "Nhãn huấn luyện được tạo theo rule; điểm mô hình không phải xác suất mắc bệnh đã hiệu chuẩn. "
            "Một lần nhập có thể trả về nhiều nguy cơ. Tuổi, khối lượng và tình trạng nền chưa biết "
            "được giữ là chưa biết. Kết quả không phải chẩn đoán bệnh."
        ),
        lifespan=lifespan,
    )

    @application.exception_handler(RequestValidationError)
    async def invalid_request(_request: Request, error: RequestValidationError) -> JSONResponse:
        # Excluding raw input also makes non-finite JSON numbers produce a clean
        # 422 response instead of an error while serializing the validation error.
        details = [
            {"loc": list(item["loc"]), "msg": item["msg"], "type": item["type"]}
            for item in error.errors()
        ]
        return JSONResponse(status_code=422, content={"detail": details})

    @application.get("/health", summary="Trạng thái tải mô hình")
    def health(request: Request) -> dict[str, Any]:
        ready = getattr(request.app.state, "predictor", None) is not None
        return {
            "status": "ready" if ready else "not_ready",
            "model_loaded": ready,
            "model_name": getattr(getattr(request.app.state, "predictor", None), "metadata", {}).get("model_name"),
            "reason": getattr(request.app.state, "model_error", "startup_not_run"),
            "prediction_kind": "environmental_risk",
            "clinical_diagnosis": False,
            "percent_kind": PERCENT_KIND,
            "percent_meaning": PERCENT_MEANING,
        }

    @application.get("/labels", summary="Các nhóm nguy cơ và mức cảnh báo")
    def labels() -> dict[str, Any]:
        from .rules import DISEASE_KEYS, LABEL_NAMES, RULE_VERSION

        return {
            "rule_version": RULE_VERSION,
            "labels": [{"key": key, "name": LABEL_NAMES[key]} for key in DISEASE_KEYS],
            "levels": [
                {"value": 0, "name": "Thấp theo rule"},
                {"value": 1, "name": "Cảnh báo"},
                {"value": 2, "name": "Cảnh báo cao"},
            ],
            "unknown_context": "Thiếu thông tin thì mức dự đoán liên quan được trả về null.",
            "prediction_kind": "environmental_risk",
            "clinical_diagnosis": False,
            "percent_kind": PERCENT_KIND,
            "percent_meaning": PERCENT_MEANING,
        }

    @application.post(
        "/predict",
        summary="Dự đoán nguy cơ từ điều kiện chuồng",
        responses={503: {"description": "Chưa có mô hình được huấn luyện hoặc tải mô hình thất bại."}},
    )
    def predict(conditions: BarnConditions, request: Request) -> dict[str, Any]:
        loaded = getattr(request.app.state, "predictor", None)
        if loaded is None:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": getattr(request.app.state, "model_error", None) or "model_not_ready",
                    "message": "Chạy notebooks/analysis.ipynb để so sánh model và tạo artifacts/selected_model.json, rồi khởi động lại API.",
                },
            )
        result = add_risk_presentation(loaded.predict(conditions.model_dump()))
        result["prediction_kind"] = "environmental_risk"
        result["clinical_diagnosis"] = False
        return result

    return application


app = create_app()
