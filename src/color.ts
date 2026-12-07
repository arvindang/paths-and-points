// CSS colors as sRGB numbers, for outputs that aren't SVG (PDF). Accepts what COLOR_RE lets in:
// hex, the CSS named colors, rgb()/hsl() and oklch()/oklab()/lab()/lch(). Environment-neutral.

export type RGBA = [number, number, number, number];

const NAMES =
  "aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32";
let named: Map<string, string> | null = null;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const gamma = (v: number) => clamp(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

function hex(h: string): RGBA | null {
  const s = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
  if (s.length !== 6 && s.length !== 8) return null;
  const n = (i: number) => parseInt(s.slice(i, i + 2), 16) / 255;
  return [n(0), n(2), n(4), s.length === 8 ? n(6) : 1];
}

/** One numeric argument: plain, percent (of `pct`), or an angle in deg/turn/rad. */
function arg(s: string, pct = 1): number {
  const v = parseFloat(s);
  if (s.endsWith("%")) return (v / 100) * pct;
  if (s.endsWith("turn")) return v * 360;
  if (s.endsWith("rad")) return (v * 180) / Math.PI;
  return v;
}

function hsl(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}

function oklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** CIE Lab (D50) → sRGB. */
function lab(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const e = 216 / 24389, k = 24389 / 27;
  const inv = (f: number) => (f ** 3 > e ? f ** 3 : (116 * f - 16) / k);
  const X = 0.3457 / 0.3585 * inv(fx), Y = L > k * e ? fy ** 3 : L / k, Z = (1 - 0.3457 - 0.3585) / 0.3585 * inv(fz);
  // Bradford D50 → D65, then XYZ → linear sRGB
  const x = 0.9554734527 * X - 0.0230985368 * Y + 0.0632593086 * Z;
  const y = -0.0283697093 * X + 1.0099954580 * Y + 0.0210413990 * Z;
  const z = 0.0123140016 * X - 0.0205076964 * Y + 1.3303659366 * Z;
  return [gamma(3.2409699419 * x - 1.5373831776 * y - 0.4986107603 * z), gamma(-0.9692436363 * x + 1.8759675015 * y + 0.0415550574 * z), gamma(0.0556300797 * x - 0.2039769589 * y + 1.0569715142 * z)];
}

/** sRGB 0–1 with alpha, or null when it isn't a color this parser knows. */
export function parseColor(input: string): RGBA | null {
  const s = input.trim().toLowerCase();
  if (s === "transparent") return [0, 0, 0, 0];
  if (s.startsWith("#")) return hex(s.slice(1));
  const fn = /^([a-z]+)\((.*)\)$/.exec(s);
  if (!fn) {
    if (!named) {
      named = new Map();
      const t = NAMES.split(" ");
      for (let i = 0; i < t.length; i += 2) named.set(t[i], t[i + 1]);
    }
    const h = named.get(s);
    return h ? hex(h) : null;
  }
  const [main, alphaPart] = fn[2].split("/");
  const parts = main.split(/[\s,]+/).filter(Boolean);
  let alpha = alphaPart != null ? arg(alphaPart.trim()) : parts.length === 4 ? arg(parts[3]) : 1;
  if (!Number.isFinite(alpha)) alpha = 1;
  if (parts.length < 3) return null;
  const [p0, p1, p2] = parts;
  let rgb: [number, number, number];
  switch (fn[1]) {
    case "rgb": case "rgba": rgb = [arg(p0, 255) / 255, arg(p1, 255) / 255, arg(p2, 255) / 255]; break;
    case "hsl": case "hsla": rgb = hsl(((arg(p0) % 360) + 360) % 360, clamp(arg(p1, 1) / (p1.endsWith("%") ? 1 : 100)), clamp(arg(p2, 1) / (p2.endsWith("%") ? 1 : 100))); break;
    case "oklab": rgb = oklab(arg(p0, 1), arg(p1, 0.4), arg(p2, 0.4)); break;
    case "oklch": {
      const h = (arg(p2) * Math.PI) / 180, c = arg(p1, 0.4);
      rgb = oklab(arg(p0, 1), c * Math.cos(h), c * Math.sin(h));
      break;
    }
    case "lab": rgb = lab(arg(p0, 100), arg(p1, 125), arg(p2, 125)); break;
    case "lch": {
      const h = (arg(p2) * Math.PI) / 180, c = arg(p1, 150);
      rgb = lab(arg(p0, 100), c * Math.cos(h), c * Math.sin(h));
      break;
    }
    default: return null;
  }
  if (rgb.some((v) => !Number.isFinite(v))) return null;
  return [clamp(rgb[0]), clamp(rgb[1]), clamp(rgb[2]), clamp(alpha)];
}
