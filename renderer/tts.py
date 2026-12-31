"""Edge TTS with word timings. usage: tts.py <voice> <out.mp3> <out.json> [rate e.g. +12%]  (text on stdin)
Note: Edge TTS is an unofficial endpoint; swap this file for Azure/Piper/ElevenLabs later without touching the rest."""
import asyncio, json, sys
import edge_tts

async def main():
    voice, mp3, js = sys.argv[1:4]
    rate = sys.argv[4] if len(sys.argv) > 4 else '+0%'
    text = sys.stdin.read().strip()
    try:
        com = edge_tts.Communicate(text, voice, rate=rate, boundary='WordBoundary')
    except TypeError:
        com = edge_tts.Communicate(text, voice, rate=rate)
    words = []
    with open(mp3 + '.part', 'wb') as f:
        async for c in com.stream():
            if c['type'] == 'audio':
                f.write(c['data'])
            elif c['type'] == 'WordBoundary':
                words.append({'t': c['offset'] / 1e7, 'd': c['duration'] / 1e7, 'w': c['text']})
    import os
    os.replace(mp3 + '.part', mp3)
    json.dump(words, open(js, 'w'), ensure_ascii=False)

asyncio.run(main())
