# So sánh mô hình dự đoán nguy cơ môi trường chuồng lợn

Python 3.12. Tại `environmental-risk`:

```bash
python -m venv .venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

Mở `notebooks/analysis.ipynb`, chọn `.venv`, **Run All**: gán nhãn → sinh dữ liệu → chạy 8 ứng viên → bảng chỉ số/confusion matrix → chọn model bằng validation → báo cáo test. Có TabM (2025), TabICLv2 (2026), FT-Transformer, CatBoost, XGBoost, các baseline và model kết hợp.

API tự đọc lựa chọn ở `artifacts/selected_model.json`:

```bash
uvicorn pig_risk.api:app --host 127.0.0.1 --port 8000
```

Thử tại `http://127.0.0.1:8000/docs`. POST `/predict`: `temperature_c`, `humidity_pct`, `co2_ppm`, `age_days`, `weight_kg`, `floor_wet`, `adverse_hours`. Ba trường đầu bắt buộc; thiếu bối cảnh thì nhóm liên quan trả `null`.

Mỗi nguy cơ có `risk_percent = 100 × (model_scores["1"] + model_scores["2"])`: điểm của các nhãn cảnh báo môi trường, **không phải xác suất mắc bệnh đã hiệu chuẩn**. `recommendations` chứa hướng xử lý ban đầu cho nhóm đang cảnh báo. Chưa đủ bối cảnh/không áp dụng thì phần trăm là `null`, không phải 0%. Đọc ảnh trong chat dùng Qwen3-VL riêng ở `Thesis/chat/vision.js`; XGBoost chỉ nhận thông số chuồng.

Bảng tổng hợp: `artifacts/model_comparison.csv`; chọn model: `artifacts/model_selection.csv`; chi tiết từng nguy cơ: `artifacts/metrics_per_risk.csv`. Dữ liệu ở `data/`, CSV gốc ở `../db-export/`. ZIP kèm trọng số TabICLv2 và giấy phép để chạy local.

Các nhãn APP/PED/E. coli/stress nhiệt là **nguy cơ môi trường theo rule**, chưa phải chẩn đoán bệnh. Tuổi/khối lượng và bối cảnh được giả lập có đánh dấu. MAE/MSE/RMSE chỉ đo sai lệch mức cảnh báo 0–1–2; R² không dùng cho nhãn phân loại.

Kiểm tra: `python -m unittest discover -s tests -v`. Trên macOS thiếu OpenMP, helper tận dụng runtime trong PyTorch bằng sửa rpath cục bộ trong venv; cần Xcode Command Line Tools, hoặc cài `libomp` bằng Homebrew.
