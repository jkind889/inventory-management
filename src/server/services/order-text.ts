import { Parser } from "htmlparser2";

const hidden = new Set(["head", "style", "script", "template", "noscript", "svg"]);
const blocks = new Set(["p", "div", "tr", "table", "ul", "ol", "li", "section", "article", "header", "footer", "blockquote", "pre", "hr", "h1", "h2", "h3", "h4", "h5", "h6"]);
// Zero-width and other invisible characters that stores use as padding.
const invisible = new RegExp("[\u00ad\u034f\u200b-\u200f\u2060\ufeff]", "g");
// Stream tags instead of building a tree, so deep nesting in a hostile message is cheap.
function htmlText(html: string) {
  let text = "", skipping = 0;
  const parser = new Parser({
    onopentagname(name) {
      if (hidden.has(name)) skipping++;
      else if (name === "br" || blocks.has(name)) text += "\n";
    },
    ontext(value) { if (!skipping) text += value.replace(/\s+/g, " "); },
    onclosetag(name) {
      if (hidden.has(name)) skipping--;
      else if (name === "td" || name === "th") text += " ";
      else if (/^(?:p|table|h[1-6])$/.test(name)) text += "\n\n";
      else if (blocks.has(name)) text += "\n";
    },
  });
  parser.end(html);
  return text;
}
export function emailText(email: { html: string | null; text: string | null }) {
  // The plain part is often only "view this in your browser", so prefer HTML.
  const text = email.html?.trim() ? htmlText(email.html) : email.text ?? "";
  return text.replace(invisible, "").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
const states = "AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY";
const cityLine = new RegExp(`\\b(?:${states})\\.?,? \\d{5}(?:-\\d{4})?\\b`);
// UK and Canadian codes look like product codes, so they only count near a heading.
const postcode = /\b[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}$|\b[A-Z]\d[A-Z] ?\d[A-Z]\d$/;
const streetLine = /^\d+[A-Za-z]?\s+(?:[\w.'-]+\s+){1,5}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|boulevard|blvd|court|ct|way|place|pl|terrace|ter|parkway|pkwy|circle|cir|highway|hwy)\b\.?(?:[ ,#].*)?$/i;
const heading = /\b(?:ship(?:ping|ped)?|deliver(?:y|ed|ing)?|bill(?:ing|ed)?)(?: to| address)\b/i;
// Best effort: remove details the order does not need before text leaves the server.
// Losing an item is worse than keeping an address, so a street needs an address
// around it ("1 TB External Drive" looks like one), and a line with a price stays.
export function redactPersonalDetails(text: string) {
  const lines = text.split("\n");
  const filled = lines.flatMap((line, index) => line.trim() ? [index] : []);
  const address = new Set<number>();
  filled.forEach((index, position) => {
    if (/\d[.,]\d{2}(?!\d)/.test(lines[index])) return;
    const near = filled.slice(Math.max(0, position - 5), position).some(row => heading.test(lines[row]));
    const nextIsCity = filled.slice(position + 1, position + 3).some(row => cityLine.test(lines[row]));
    if (cityLine.test(lines[index]) || (near && postcode.test(lines[index].trim())) || ((near || nextIsCity) && streetLine.test(lines[index].trim()))) address.add(index);
  });
  return lines.map((line, index) => address.has(index) ? "[address]" : line
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/(?<![\w-])(?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\w-])/g, "[phone]")
    .replace(/((?:ending|ends) (?:in|with)|[*•x]{2,})\s*\d{4}\b/gi, "$1 [card]")).join("\n");
}
