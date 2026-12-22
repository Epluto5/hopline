/** Turns the map into a picture that looks the same outside of the app. */

const NS = "http://www.w3.org/2000/svg";
const PAD = 40;
const TITLE = 56;
/** Two pixels per point keeps text sharp on most screens. */
const SCALE = 2;
/** Browsers refuse to make larger pictures than about this. */
const MAX_SIDE = 12_000;

const STYLES = ["fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "paint-order", "opacity", "font-family", "font-size", "font-weight"];

const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
const colors = new Map<string, string>();

/** Drawing programs don't know newer ways to write a color, such as `oklab()`. */
function plainColor(color: string): string {
  if (color === "none" || !/\(/.test(color)) return color;
  let plain = colors.get(color);
  if (!plain) {
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
    plain = a === 255 ? `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}` : `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
    colors.set(color, plain);
  }
  return plain;
}

/** Writes what the stylesheet does into the copy itself. Parts that can't be seen are left out. */
function copyStyles(from: Element, to: Element) {
  const style = getComputedStyle(from);
  if (style.opacity === "0") return to.remove();
  if (from.tagName !== "g" && from.tagName !== "title") {
    for (const name of STYLES) {
      const value = style.getPropertyValue(name);
      if (value) to.setAttribute(name, name === "fill" || name === "stroke" ? plainColor(value) : value.replaceAll('"', "'"));
    }
  } else if (style.opacity !== "1") to.setAttribute("opacity", style.opacity);
  for (const name of ["class", "tabindex", "role", "aria-label"]) to.removeAttribute(name);
  const children = [...to.children];
  [...from.children].forEach((child, i) => copyStyles(child, children[i]));
}

/** The app's own fonts as part of the file, so the picture doesn't depend on what is installed. */
async function fontFaces(families: string[]): Promise<string> {
  const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => ({ rule, base: sheet.href ?? location.href })));
  const faces = await Promise.all(rules.map(async ({ rule, base }) => {
    if (!(rule instanceof CSSFontFaceRule)) return "";
    const family = rule.style.getPropertyValue("font-family").replace(/["']/g, "");
    const url = rule.style.getPropertyValue("src").match(/url\(["']?([^"')]+)/)?.[1];
    if (!families.includes(family) || !url) return "";
    const blob = await (await fetch(new URL(url, base))).blob();
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return `@font-face{font-family:'${family}';font-weight:${rule.style.getPropertyValue("font-weight")};src:url(${data}) format('woff2')}`;
  }));
  return faces.join("");
}

export interface Picture {
  svg: string;
  width: number;
  height: number;
}

/** Draws all of `stage`, also what is off the screen, with a title above it. */
export async function takePicture(stage: SVGGElement, bounds: { left: number; top: number; width: number; height: number }, title: string): Promise<Picture> {
  const make = (tag: string, attributes: Record<string, string | number>, content = "") => {
    const element = document.createElementNS(NS, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    element.textContent = content;
    return element;
  };
  const page = getComputedStyle(document.querySelector(".map")!);
  const ink = plainColor(page.color);
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = '700 22px "Gabarito Variable"';
  const width = Math.ceil(Math.max(bounds.width, measure.measureText(title).width + 130) + PAD * 2);
  const height = Math.ceil(bounds.height + PAD * 2 + TITLE);

  const copy = stage.cloneNode(true) as SVGGElement;
  copyStyles(stage, copy);
  copy.setAttribute("transform", `translate(${(width - bounds.width) / 2 - bounds.left},${PAD + TITLE - bounds.top})`);
  const root = make("svg", { xmlns: NS, width, height, viewBox: `0 0 ${width} ${height}` });
  root.append(
    make("style", {}, await fontFaces(["Gabarito Variable", "Figtree Variable"])),
    make("rect", { width, height, fill: plainColor(page.backgroundColor) }),
    make("text", { x: PAD, y: PAD + 14, fill: ink, "font-family": "'Gabarito Variable', sans-serif", "font-size": 22, "font-weight": 700 }, title),
    make("text", { x: width - PAD, y: PAD + 14, fill: ink, opacity: 0.6, "text-anchor": "end", "font-family": "'Figtree Variable', sans-serif", "font-size": 14, "font-weight": 500 }, "Hopline"),
    copy,
  );
  return { svg: new XMLSerializer().serializeToString(root), width, height };
}

export async function toPng({ svg, width, height }: Picture): Promise<Blob> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const scale = Math.min(SCALE, MAX_SIDE / width, MAX_SIDE / height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture is too large to make."))), "image/png"));
}

export function download(blob: Blob, name: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
