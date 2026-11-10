import type { GalleryImage, LoadedImage } from "../components/chatImages/source.js";
export type ImageEvidenceFactory = (host: HTMLElement, image: GalleryImage, loaded: LoadedImage) => (() => void) | undefined;
let factory: ImageEvidenceFactory | undefined;
export function installImageEvidenceFactory(value: ImageEvidenceFactory): () => void { factory = value; return () => { if (factory === value) factory = undefined; }; }
export function mountImageEvidence(host: HTMLElement, image: GalleryImage, loaded: LoadedImage): (() => void) | undefined { return factory?.(host, image, loaded); }
