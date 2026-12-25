# Skill Pack: Maritime Documentary & Deck Officer Training

Use this skill for shipboard procedures, cargo hold inspections, hatch cover tightness tests, bridge/engine room explainers, and maritime safety films.

## Non-Negotiable Accuracy Rules
1. **Exact engineering labels & measurements:** Preserve units and numbers verbatim (`mm`, `bar`, `kPa`, `% OHA`, `dB`, `m`, `kn`, `°C`, `IMO`, `SOLAS`, `ILLC`, `IACS UR`). Never round, paraphrase, or invent readings.
2. **Rank stripes & uniform fidelity:** When officers appear in supplied photos or generated clips, **never** alter, crop ambiguously, or mislabel epaulette rank stripes, cap insignia, collar tabs, or uniform color:
   - Master / Captain: **4 gold stripes**
   - Chief Officer / Chief Engineer: **3 gold stripes** (verify supplied brief/reference if 4-stripe C/E applies to vessel)
   - Second Officer / 2nd Engineer: **2 gold stripes**
   - Third Officer / 3rd Engineer: **1 gold stripe**
   - Always treat supplied `source_assets` and `rank_stripes` fields as authoritative over assumptions.
3. **Reference material as guidance, not fabrication:** Never invent vessel names, port dates, inspection pass/fail scores, or casualty statistics not present in the director brief.
4. **Visual clarity for maritime deck imagery:**
   - Place photographic deck/hatch images at `z_index: 0` with gentle push-in (`scale_x`/`scale_y` `1.0 → 1.06–1.10`, subtle `pivot_x`/`pivot_y`).
   - Add a **semi-transparent** directional dark scrim (`rgba(6,10,18,0.88)` → `rgba(6,10,18,0.0)`) above bright sky/sea/steel reflections — never fully opaque across the whole image.
   - Use crisp maritime palette accents (`#5EF0D2` teal highlight, `#F8FAFC` primary white, `#CBD5E1` secondary slate, `#F59E0B` caution amber).
5. **Subtitle & narration discipline:** Place lower-third titles and captions cleanly inside safe margins (`>= 72px` from edges) so they never block hatch seams, ultrasonic receiver probes, or officer epaulettes.
6. **Audio discipline:** Narration/VO leads (`volume: 1.0`); `bed:ambient_maritime` or `bed:documentary_warm` stays `<= 0.09`; procedural cues (`synth:sonar_ping`, `synth:beep`, `synth:water_hiss`) sit softly on beat transitions only.
