"""Word timings for a user's own voice-over. usage: asr.py <audio> <out.json> <lang en|hi|mr>
Writes [{"t": start_s, "d": dur_s, "w": word}, ...]. Runs faster-whisper "small" on CPU (int8)."""
import json, os, subprocess, sys
os.environ.setdefault('HF_HOME', '/data/spikes/studio/cache/hf')
import numpy as np
from faster_whisper import WhisperModel

audio, out, lang = sys.argv[1:4]
# decode with the studio's ffmpeg (16 kHz mono float) instead of PyAV, which breaks on some versions
pcm = subprocess.run(['/data/video-studio/bin/ffmpeg', '-v', 'error', '-i', audio, '-f', 'f32le', '-ac', '1', '-ar', '16000', '-'],
                     check=True, capture_output=True).stdout
samples = np.frombuffer(pcm, dtype=np.float32)
model = WhisperModel('small', device='cpu', compute_type='int8', cpu_threads=4)
segs, _ = model.transcribe(samples, language=lang, word_timestamps=True, vad_filter=True, beam_size=5)
words = [{'t': round(w.start, 3), 'd': round(w.end - w.start, 3), 'w': w.word.strip()}
         for s in segs for w in (s.words or []) if w.word.strip()]
with open(out + '.part', 'w') as f:
    json.dump(words, f, ensure_ascii=False)
os.replace(out + '.part', out)
