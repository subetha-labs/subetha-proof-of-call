"""Render the video cards (demo/video/cards.html) to 1920x1080 PNG files in demo/video/cards/.

    uv run --no-project --with playwright python demo/video/render-cards.py

Before the first run, put the font and the wordmark in demo/video/.assets/ (not tracked):
    dm-sans.ttf                   DM Sans (SIL Open Font License)
    subetha-wordmark-color.svg    the SubEtha wordmark
Without them the cards use the system sans-serif and a text wordmark.
"""
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
OUT = HERE / "cards"
OUT.mkdir(exist_ok=True)

with sync_playwright() as p:
    try:
        browser = p.chromium.launch()
    except Exception:  # no bundled browser for this Playwright version: use the installed Google Chrome
        browser = p.chromium.launch(channel="chrome")
    page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
    for card in ["C1", "C2", "C3", "C4", "C5", "M2", "M3", "M4", "M5", "S10"]:
        page.goto(f"{(HERE / 'cards.html').as_uri()}?card={card}")
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(200)
        box = page.evaluate(
            "(() => { const s = document.querySelector('.slide.active'); return [s.scrollWidth, s.scrollHeight, s.id]; })()"
        )
        assert box == [1920, 1080, card], box
        page.screenshot(path=str(OUT / f"{card}.png"), clip={"x": 0, "y": 0, "width": 1920, "height": 1080})
        print(f"wrote cards/{card}.png")
    browser.close()
