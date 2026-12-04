// Minimal stand-in for `react-pdf` used by the Node verification scripts.
import * as pdfjsNS from 'pdfjs-dist/legacy/build/pdf.mjs';
export const pdfjs = pdfjsNS.default ?? pdfjsNS;
export const Document = (props) => props.children ?? null;
export const Page = () => null;
export default { Document, Page, pdfjs };
