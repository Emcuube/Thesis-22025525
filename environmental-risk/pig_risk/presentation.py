"""Serving-only presentation of model scores and practical barn checks.

The existing classifier has three *rule-derived environmental* classes. The
displayed percentage sums the two warning-class scores; it must never be
described as clinical disease probability or as a calibrated confidence.
"""

from __future__ import annotations

from math import isfinite
from typing import Any


PERCENT_KIND = "model_warning_score"
PERCENT_MEANING = (
    "Tổng điểm mô hình cho hai nhãn cảnh báo môi trường (mức 1 và 2), "
    "quy đổi sang %; chưa hiệu chuẩn thành xác suất mắc bệnh."
)

# Reviewed against the project's knowledge base and the primary references
# below. These are environmental checks/supportive steps, never prescriptions.
RECOMMENDATIONS = {
    "app": [
        {
            "action": "Kiểm tra quạt, cửa lấy gió và tăng thông khí phù hợp; dọn chất thải, khắc phục chỗ rò nước.",
            "reason": "Giảm tích tụ khí và ẩm trong chuồng; theo dõi lại CO₂, độ ẩm và nhiệt độ sau điều chỉnh.",
        },
        {
            "action": "Theo dõi ho, ăn uống và số con có biểu hiện; hạn chế chuyển lợn nghi bệnh sang ô khác, dùng dụng cụ riêng.",
            "reason": "Cảnh báo môi trường giúp ưu tiên kiểm tra đàn, chưa xác định lợn nhiễm APP.",
        },
        {
            "action": "Liên hệ thú y sớm nếu khó thở rõ, nằm bệt hoặc có con chết đột ngột.",
            "reason": "Cần khám và lấy mẫu để xác định nguyên nhân, lựa chọn xử lý phù hợp.",
        },
    ],
    "ped": [
        {
            "action": "Giữ khu lợn con sạch, khô và đủ ấm theo tuổi; kiểm tra thiết bị sưởi và tránh gió lùa.",
            "reason": "Lợn con bị lạnh hoặc nền ẩm cần được chỉnh điều kiện nuôi trước mắt.",
        },
        {
            "action": "Theo dõi khả năng bú/uống, nôn và tiêu chảy; hạn chế mang phân, giày dép hoặc dụng cụ bẩn sang ô khác.",
            "reason": "PED có thể lây qua phân và môi trường nhiễm bẩn; tiêu chảy có nhiều nguyên nhân khác nhau.",
        },
        {
            "action": "Liên hệ thú y sớm nếu lợn con bỏ bú, yếu, tiêu chảy nhiều hoặc nhiều con cùng mắc.",
            "reason": "Cần đánh giá mất nước và xác định tác nhân trước khi điều trị.",
        },
    ],
    "ecoli": [
        {
            "action": "Làm sạch chất bẩn, giữ nền khô và vùng lợn con đủ ấm theo tuổi; khắc phục nguồn nước rò.",
            "reason": "Môi trường sạch, khô và tránh lạnh giúp giảm yếu tố bất lợi ở lợn con.",
        },
        {
            "action": "Theo dõi bú/uống và tiêu chảy, dùng dụng cụ riêng giữa các ô và ghi lại số con bị ảnh hưởng.",
            "reason": "Màu phân không đủ để xác định E. coli; cần theo dõi mức độ và diễn biến của đàn.",
        },
        {
            "action": "Nhờ thú y đánh giá sớm khi lợn bỏ bú, yếu hoặc tiêu chảy nhiều; việc dùng thuốc cần theo nguyên nhân và hướng dẫn thú y.",
            "reason": "Cần xác định tác nhân và đánh giá mất nước; không chọn thuốc từ điểm mô hình.",
        },
    ],
    "heat_stress": [
        {
            "action": "Kiểm tra quạt và cửa gió, bảo đảm nước uống sạch luôn có sẵn và dễ tiếp cận.",
            "reason": "Thông khí và nước uống giúp lợn ứng phó với nóng; kiểm tra lại nhiệt độ và độ ẩm sau điều chỉnh.",
        },
        {
            "action": "Bố trí chỗ mát, áp dụng làm mát phù hợp với chuồng; hạn chế xua đuổi hoặc vận chuyển lúc nóng.",
            "reason": "Hiệu quả làm mát giảm khi ẩm cao; chọn biện pháp theo tuổi và điều kiện nuôi.",
        },
        {
            "action": "Theo dõi thở gấp, yếu và mức ăn/uống; nếu khó thở rõ hoặc nằm bệt, liên hệ thú y sớm.",
            "reason": "Cần đánh giá trực tiếp khi có biểu hiện nặng hoặc không cải thiện.",
        },
    ],
}

RECOMMENDATION_SOURCES = {
    "app": [
        "https://open.lib.umn.edu/swinedisease/chapter/pleuropneumonia-due-to-actinobacillus-spp/",
        "https://blog-swine.extension.umn.edu/2026/07/swine-u-working-through-summer-heat.html",
    ],
    "ped": ["https://open.lib.umn.edu/swinedisease/chapter/coronaviruses-tge-and-ped/"],
    "ecoli": ["https://open.lib.umn.edu/swinedisease/chapter/colibacillosis/"],
    "heat_stress": ["https://blog-swine.extension.umn.edu/2026/07/swine-u-working-through-summer-heat.html"],
}


def warning_percent(risk: dict[str, Any]) -> float | None:
    """Return 100 * (p(rule warning) + p(rule high)); abstentions stay null."""
    if risk.get("context_status") != "assessed" or risk.get("level") not in (0, 1, 2):
        return None
    scores = risk.get("model_scores")
    if not isinstance(scores, dict):
        return None
    values = [scores.get(str(level)) for level in range(3)]
    if any(isinstance(value, bool) or not isinstance(value, (int, float))
           or not isfinite(value) or not 0 <= value <= 1 for value in values):
        return None
    # Predictors round scores to six decimals. Allow only that rounding error;
    # malformed scores are not normalized into seemingly valid percentages.
    if abs(sum(values) - 1.0) > 1e-4:
        return None
    return round(min(1.0, values[1] + values[2]) * 100.0, 1)


def add_risk_presentation(result: dict[str, Any]) -> dict[str, Any]:
    """Copy the serving response; keep the old class/scores for compatibility."""
    updated = dict(result)
    risks = result.get("risks")
    if not isinstance(risks, list):
        return updated
    presented = []
    for risk in risks:
        item = dict(risk)
        key = item.get("key")
        warned = item.get("context_status") == "assessed" and item.get("level") in (1, 2)
        item.update(
            risk_percent=warning_percent(item),
            percent_kind=PERCENT_KIND,
            percent_meaning=PERCENT_MEANING,
            recommendations=[dict(entry) for entry in RECOMMENDATIONS.get(key, [])] if warned else [],
            recommendation_sources=list(RECOMMENDATION_SOURCES.get(key, [])) if warned else [],
        )
        presented.append(item)
    updated["risks"] = presented
    updated["percent_kind"] = PERCENT_KIND
    updated["percent_meaning"] = PERCENT_MEANING
    return updated
