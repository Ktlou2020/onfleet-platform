#!/usr/bin/env bash
#
# Build the home-screen icons each brand installs with, from the brand mark.
#
# These are generated rather than drawn so the set stays consistent and can be
# rebuilt when a mark changes. Run from anywhere; needs ImageMagick:
#
#   frontend/scripts/make-icons.sh
#
# What a brand needs, and why there is more than one file:
#
#   any        the icon as we drew it, rounded corners and all. Used where the
#              platform shows it unaltered — the browser tab, a desktop
#              install, the task switcher.
#   maskable   the same mark on a square that bleeds to every edge. Android
#              crops an installed icon to whatever shape the launcher uses, a
#              circle on most phones, so an icon with transparent corners gets
#              a chewed edge and anything near the rim is cut off. The mark is
#              kept inside the middle 52% — comfortably within the safe zone a
#              circular crop leaves — and the colour runs to the edge so there
#              is always something to crop.
#   apple      iOS does its own rounding and paints transparency black, so this
#              one is square and fully opaque.
#
# Keep these in step with the icon paths in backend/src/brand.js.

set -euo pipefail

cd "$(dirname "$0")/.."
PUBLIC="public"

command -v convert >/dev/null || { echo "ImageMagick (convert) is required" >&2; exit 1; }

# These are two flat colours and one antialiased edge, which a truecolour PNG
# stores at about 210KB and a 64-colour palette stores at about 38KB with no
# visible difference. The icons are fetched on a phone, often on mobile data,
# often on a bad line — the five-sixths is worth having.
OPTIMISE=(-strip -colors 64 -define png:compression-level=9)

# ── OnFleet ────────────────────────────────────────────────────────────────
#
# OnFleet ships a wordmark, not an app icon: logo.png is "OnFLEET" lying in a
# band across an otherwise empty square. Shrunk to 192px of home screen it is
# an illegible smear, so the icon is built from the one part of the mark that
# reads on its own — the power symbol standing in for the O — on a tile in the
# brand blue. The crop is a fixed window on that file; if logo.png is ever
# redrawn, check it still frames the symbol.
ONFLEET_BG="#1E88D1"
ONFLEET_GLYPH_CROP="72x76+90+215"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

convert "$PUBLIC/logo.png" -crop "$ONFLEET_GLYPH_CROP" +repage -trim +repage \
  -fill white -colorize 100% "$work/onfleet-glyph.png"

# Rounded tile, mark at 60% — the icon as drawn.
for size in 192 512; do
  radius=$(( size * 22 / 100 ))
  glyph=$(( size * 60 / 100 ))
  convert -size "${size}x${size}" xc:none -fill "$ONFLEET_BG" \
    -draw "roundrectangle 0,0 $((size-1)),$((size-1)) $radius,$radius" \
    \( "$work/onfleet-glyph.png" -resize "${glyph}x${glyph}" \) \
    -gravity center -composite \
    "${OPTIMISE[@]}" "$PUBLIC/icon-${size}.png"
done

# Full-bleed square, mark at 52% — survives a circular crop.
convert -size 512x512 xc:"$ONFLEET_BG" \
  \( "$work/onfleet-glyph.png" -resize 266x266 \) -gravity center -composite \
  -alpha off "${OPTIMISE[@]}" "$PUBLIC/icon-maskable-512.png"

# Opaque square for iOS, mark at 58%.
convert -size 180x180 xc:"$ONFLEET_BG" \
  \( "$work/onfleet-glyph.png" -resize 104x104 \) -gravity center -composite \
  -alpha off "${OPTIMISE[@]}" "$PUBLIC/apple-touch-icon.png"

# ── Pillion ────────────────────────────────────────────────────────────────
#
# Pillion was given proper square icons, so there is nothing to rebuild — only
# the maskable one is missing. Its tile has rounded corners with transparency
# outside them, which a circular crop turns into four nicks, so the corners are
# filled with the tile's own colour to make it bleed to the edge.
PILLION_BG="#0C4A5A"
convert -size 512x512 xc:"$PILLION_BG" \
  "$PUBLIC/brand/pillion-icon-512.png" -composite \
  -alpha off "${OPTIMISE[@]}" "$PUBLIC/brand/pillion-icon-maskable-512.png"

echo "Wrote:"
for f in "$PUBLIC/icon-192.png" "$PUBLIC/icon-512.png" "$PUBLIC/icon-maskable-512.png" \
         "$PUBLIC/apple-touch-icon.png" "$PUBLIC/brand/pillion-icon-maskable-512.png"; do
  printf '  %-46s %s\n' "$f" "$(identify -format '%wx%h' "$f")"
done
