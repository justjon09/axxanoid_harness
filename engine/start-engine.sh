#!/bin/bash
# ==========================================
# Llama.cpp Engine Startup Configuration (24GB Apple Silicon Optimized)
# ==========================================

# Navigate to the script's directory so relative paths in models.ini resolve correctly
cd "$(dirname "$0")"

# Nomic runs in the background (indicated by the & symbol), converts text into numerical arrays (vectors) for ChromaDB
echo ">>> Starting Embedding Engine (Nomic) on port 8081..."
llama-server \
  --model ./models/nomic-embed-text-v1.5.Q4_K_M.gguf \
  --port 8081 \
  --embedding \
  -c 2048 \
  > /dev/null 2>&1 &
EMBED_PID=$!

# Trap exit BEFORE starting the foreground server so Ctrl+C cleans up port 8081
trap "kill $EMBED_PID 2>/dev/null" EXIT

echo ">>> Starting Inference Engine on port 8080..."
llama-server \
  --models-preset ./models.ini \
  --port 8080 \
  -fa 1 \
  -c 16384 \
  --jinja \
  --cache-type-k q8_0 \
  --cache-type-v q8_0
