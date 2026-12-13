#!/usr/bin/env python3
"""Génère dark.css à partir de style.css.

Chaque couleur claire/neutre voit sa luminosité inversée (teinte et saturation conservées) ;
les couleurs d'accent saturées de luminosité moyenne restent telles quelles.
Les règles sont préfixées par :root[data-theme=dark]. Relancer après toute modification
de style.css :  python3 tools/build-dark.py
Les retouches manuelles se trouvent dans tools/dark-overrides.css et sont ajoutées à la fin.
"""
import colorsys, pathlib, re

ROOT = pathlib.Path(__file__).resolve().parent.parent
CSS = (ROOT / 'style.css').read_text()
OVERRIDES = (ROOT / 'tools' / 'dark-overrides.css').read_text()
HEX = re.compile(r'#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b')
COLOR_PROPS = ('color', 'background', 'background-color', 'border', 'border-color', 'border-top', 'border-bottom',
               'border-left', 'border-right', 'outline', 'fill', 'stroke', 'border-top-color', 'border-bottom-color',
               'border-left-color', 'border-right-color', 'caret-color', 'accent-color', 'text-decoration-color')

def convert(match):
    h = match.group(1)
    if len(h) in (3, 4):
        h = ''.join(c * 2 for c in h)
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    alpha = h[6:8]
    hue, light, sat = colorsys.rgb_to_hls(r, g, b)
    if sat > .38 and .32 < light < .72:   # accents : orange, vert macro, violet…
        return match.group(0)
    light = .07 + (1 - light) * .86
    sat = min(sat, .35)
    r, g, b = colorsys.hls_to_rgb(hue, light, sat)
    return '#' + ''.join(f'{round(v * 255):02x}' for v in (r, g, b)) + alpha

def scope(selectors):
    out = []
    for sel in selectors.split(','):
        sel = sel.strip()
        if not sel:
            continue
        if sel.startswith(':root'):
            out.append(':root[data-theme=dark]' + sel[5:])
        elif sel.startswith('html'):
            out.append('html[data-theme=dark]' + sel[4:])
        else:
            out.append(':root[data-theme=dark] ' + sel)
    return ','.join(out)

def declarations(body):
    kept = []
    for decl in body.split(';'):
        if ':' not in decl:
            continue
        prop, value = decl.split(':', 1)
        prop = prop.strip()
        if (prop in COLOR_PROPS or prop.startswith('--')) and HEX.search(value):
            kept.append(f'{prop}:{HEX.sub(convert, value.strip())}')
    return ';'.join(kept)

def walk(text):
    """Parcourt une suite de règles (éventuellement imbriquées dans @media)."""
    out, i = [], 0
    while i < len(text):
        start = text.find('{', i)
        if start < 0:
            break
        head = text[i:start].strip()
        depth, j = 1, start + 1
        while depth:
            depth += {'{': 1, '}': -1}.get(text[j], 0)
            j += 1
        body = text[start + 1:j - 1]
        head = re.sub(r'/\*.*?\*/', '', head, flags=re.S).strip()
        if head.startswith('@media') or head.startswith('@supports'):
            inner = walk(body)
            if inner:
                out.append(f'{head}{{{inner}}}')
        elif not head.startswith('@'):
            decl = declarations(body)
            if decl:
                out.append(f'{scope(head)}{{{decl}}}')
        i = j
    return '\n'.join(out)

css = re.sub(r'/\*.*?\*/', '', CSS, flags=re.S)
generated = walk(css)
(ROOT / 'dark.css').write_text('/* Généré par tools/build-dark.py — ne pas modifier à la main. */\n' + generated + '\n' + OVERRIDES)
print(f'dark.css : {generated.count(chr(10)) + 1} règles')
