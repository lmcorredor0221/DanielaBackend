FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
COPY scripts/embeddings/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt && pip check \
    && useradd --system --uid 10001 --no-create-home embeddings
COPY scripts/embeddings/server.py ./server.py
RUN python -m py_compile server.py
USER embeddings
CMD ["python", "server.py"]
