"""Make static Outfit weights from the repository's own font package."""
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
for w in (500, 700, 900):
    f = TTFont("../../node_modules/@fontsource-variable/outfit/files/outfit-latin-wght-normal.woff2")
    f = instantiateVariableFont(f, {"wght": w}); f.flavor = None
    for n in f["name"].names:
        if n.nameID in (1, 16): n.string = f"Out{w}"
    f.save(f"build/Out{w}.ttf")
