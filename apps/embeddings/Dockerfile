FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir --only-binary=:all: onnxruntime==1.23.2 numpy==2.3.5 \
 && pip install --no-cache-dir --only-binary=:all: --no-deps tokenizers==0.22.1
ADD --checksum=sha256:6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4 https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/ea104dacec62c0de699686887e3f920caeb4f3e3/onnx/model_quantized.onnx model.onnx
ADD --checksum=sha256:d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66 https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/ea104dacec62c0de699686887e3f920caeb4f3e3/tokenizer.json tokenizer.json
RUN chmod 444 model.onnx tokenizer.json
COPY server.py .
USER 65534
CMD ["python", "-B", "server.py"]
