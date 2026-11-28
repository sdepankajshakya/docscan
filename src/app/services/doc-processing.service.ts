import { Injectable, inject, OnDestroy } from '@angular/core';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Camera, CameraResultType, CameraSource, Photo, GalleryPhotos, GalleryPhoto } from '@capacitor/camera';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, PDFName, JpegEmbedder, PDFImage } from 'pdf-lib';
import { EdgeDetectionService } from './edge-detection.service';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { BoundedMemoryCache } from './bounded-cache';
import { DeviceCapabilityService } from './device-capability.service';

// Configure PDF.js worker - use local file instead of CDN
pdfjsLib.GlobalWorkerOptions.workerSrc = 'assets/pdf.worker.min.js';

export interface NativeStorageExportPluginInterface {
    exportWithSAF(options: {
        fileName: string;
        base64Data: string;
        mimeType?: string;
    }): Promise<{ success: boolean; cancelled?: boolean; uri?: string; message?: string }>;

    exportToMediaStore(options: {
        fileName: string;
        base64Data: string;
        mimeType?: string;
        directory?: 'DOCUMENTS' | 'DOWNLOADS';
    }): Promise<{ success: boolean; path?: string; uri?: string; message?: string }>;
}

export const NativeStorageExport = registerPlugin<NativeStorageExportPluginInterface>('NativeStorageExport');

/**
 * Reusable helper to release canvas backing store GPU memory immediately.
 */
export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
}

export interface ManualAdjustments {
    brightness: number; // -100 to +100
    contrast: number;   // -100 to +100
    sharpness: number;  // 0 to 100
    saturation: number; // -100 to +100
}

export function isDefaultAdjustments(adj?: ManualAdjustments | null): boolean {
    if (!adj) return true;
    return adj.brightness === 0 && adj.contrast === 0 && adj.sharpness === 0 && adj.saturation === 0;
}

export interface FilterOptions {
    thresholdC?: number;
    brightnessAmount?: number;
    manualAdjustments?: ManualAdjustments;
}

export interface PDFExportOptions {
    totalPages?: number;
    onProgress?: (progress: { page: number; total: number; percentage: number }) => void;
    abortSignal?: AbortSignal;
    scale?: number;
    quality?: number;
    pageFilters?: FilterType[];
    pageAdjustments?: ManualAdjustments[];
    manualAdjustments?: ManualAdjustments;
    filterOptions?: FilterOptions;
}

export interface ImageExportOptions {
    pages?: number[]; // 1-based page numbers to export. If omitted or empty, exports all pages
    quality?: number; // JPEG quality (default 0.85)
    scale?: number;   // Rendering scale for PDF pages
    onProgress?: (progress: { current: number; total: number; percentage: number }) => void;
    abortSignal?: AbortSignal;
    password?: string;
}

export interface ExportedImageResult {
    fileName: string;
    pageNum: number;
    path: string;       // path in Directory.Cache
    uri: string;        // Native file:// or content:// or object URL
    base64Data?: string;// Raw base64 data for storage export
    blob?: Blob;
}

export interface PDFExtractionOptions {
    scale?: number;
    quality?: number;
    saveToTempFiles?: boolean;
    virtualize?: boolean; // When true and pages > 10, enables instant virtual PDF session
    onProgress?: (pageNum: number, totalPages: number) => void;
    abortSignal?: AbortSignal;
    password?: string;
}

/**
 * Service to handle document capture and image processing.
 * Responsible for interfacing with the Camera plugin and performing
 * canvas-based manipulations like grayscale and thresholding.
 * Also handles PDF processing and generation.
 * Includes OpenCV.js-based edge detection for document scanning.
 */

export type FilterType = 'original' | 'grayscale' | 'adaptive-threshold' | 'high-contrast' | 'invert' | 'sepia' | 'brightness' | 'vibrant' | 'print-bw';

export interface ScannedDocument {
    name: string;
    date: string;
    thumbnail: string | null;
    displayThumbnail?: string; // RUNTIME ONLY: Base64/Blob URL for UI
    fullImage?: string;
    type?: 'image' | 'pdf';
    pageCount?: number;        // Preserves multi-page relationships (Req 5)
    pageRefs?: string[];       // Virtual or relative page references
    pageFilters?: FilterType[];
    pageAdjustments?: ManualAdjustments[];
    manualAdjustments?: ManualAdjustments;
    filterOptions?: FilterOptions;
    wasPasswordProtected?: boolean;
    fileSize?: number;         // File size in bytes (Req: Document Information)
}

export interface DocumentCatalogPayload {
    version: number;
    lastSaved: number;
    documents: ScannedDocument[];
}

export type CatalogLoadStatus =
    | 'clean_install'
    | 'loaded_ok'
    | 'recovered_from_tmp'
    | 'recovered_from_bak'
    | 'recovered_orphans'
    | 'transient_error';

export interface MigrationState {
    inProgress: boolean;
    fromVersion: number;
    toVersion: number;
    startedAt: number;
    migratedThumbnails?: Array<{ original: string; migrated: string }>;
}

export interface ActiveDocumentState {
    image: string; // Data URL for single image
    images?: string[]; // Data URLs for multiple pages
    originalName?: string;
    originalDoc?: ScannedDocument;
    pageFilters?: FilterType[];
    pageAdjustments?: ManualAdjustments[];
    manualAdjustments?: ManualAdjustments;
    filterOptions?: FilterOptions;
    currentPage?: number;
    wasPasswordProtected?: boolean;
    originalPassword?: string;
}

export interface EdgeDetectionState {
    imageData: string;
    detectedCorners?: Array<{ x: number; y: number }>;
    originalName?: string;
    sessionPages?: string[]; // Accumulated pages in current multi-page scanning session
    pageIndex?: number;      // Specific page index being cropped/re-adjusted from editor
    returnToEditor?: boolean; // Return to editor after crop
    isMultiScan?: boolean;   // Whether this is part of a multi-page camera session
}

export interface ProcessingState {
    fileName: string;
    progress: number; // 0-100
    totalPages?: number;
    processedPages?: number;
    timestamp: number;
    data?: any;
}

/**
 * Custom PDF image embedder for lossless FlateDecode images (1-bit, 8-bit DeviceGray, 24-bit DeviceRGB).
 * Implements JpegEmbedder prototype shape to allow seamless encapsulation in pdf-lib PDFImage instances.
 */
export class FlateImageEmbedder {
    public width: number;
    public height: number;
    public bitsPerComponent: number;
    public colorSpace: string;
    public imageData: Uint8Array;
    public isCompressed: boolean;
    public decode?: number[];

    constructor(
        data: Uint8Array,
        width: number,
        height: number,
        colorSpace: string = 'DeviceGray',
        bitsPerComponent: number = 8,
        isCompressed: boolean = true,
        decode?: number[]
    ) {
        this.imageData = data;
        this.width = width;
        this.height = height;
        this.colorSpace = colorSpace;
        this.bitsPerComponent = bitsPerComponent;
        this.isCompressed = isCompressed;
        this.decode = decode;
    }

    async embedIntoContext(context: any, ref?: any): Promise<any> {
        const streamDict: Record<string, any> = {
            Type: 'XObject',
            Subtype: 'Image',
            BitsPerComponent: this.bitsPerComponent,
            Width: this.width,
            Height: this.height,
            ColorSpace: this.colorSpace
        };
        if (this.decode) {
            streamDict['Decode'] = this.decode;
        }

        const xObject = this.isCompressed
            ? context.stream(this.imageData, { ...streamDict, Filter: 'FlateDecode' })
            : context.flateStream(this.imageData, streamDict);

        if (ref) {
            context.assign(ref, xObject);
            return ref;
        } else {
            return context.register(xObject);
        }
    }
}
Object.setPrototypeOf(FlateImageEmbedder.prototype, JpegEmbedder.prototype);

export class Flate1BitEmbedder extends FlateImageEmbedder {
    constructor(data: Uint8Array, width: number, height: number, isCompressed: boolean = true) {
        super(data, width, height, 'DeviceGray', 1, isCompressed, [0, 1]);
    }
}
Object.setPrototypeOf(Flate1BitEmbedder.prototype, JpegEmbedder.prototype);

const FILTER_WORKER_SCRIPT = `
let isOffscreenJpegSupported = null;

async function compressDeflate(uint8Data) {
    if (typeof CompressionStream !== 'undefined') {
        try {
            const cs = new CompressionStream('deflate');
            const writer = cs.writable.getWriter();
            writer.write(uint8Data);
            writer.close();
            const reader = cs.readable.getReader();
            const chunks = [];
            let totalLen = 0;
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                chunks.push(value);
                totalLen += value.length;
            }
            const out = new Uint8Array(totalLen);
            let offset = 0;
            for (const chunk of chunks) {
                out.set(chunk, offset);
                offset += chunk.length;
            }
            return out;
        } catch (e) {
            return null;
        }
    }
    return null;
}

async function checkOffscreenJpegSupport() {
    if (isOffscreenJpegSupported !== null) return isOffscreenJpegSupported;
    if (typeof OffscreenCanvas === 'undefined' || typeof OffscreenCanvas.prototype.convertToBlob !== 'function') {
        isOffscreenJpegSupported = false;
        return false;
    }
    try {
        const testCanvas = new OffscreenCanvas(1, 1);
        const testCtx = testCanvas.getContext('2d');
        if (!testCtx) {
            isOffscreenJpegSupported = false;
            return false;
        }
        const blob = await testCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
        isOffscreenJpegSupported = !!blob && (blob.type === 'image/jpeg' || blob.size > 0);
        testCanvas.width = 0;
        testCanvas.height = 0;
    } catch (e) {
        isOffscreenJpegSupported = false;
    }
    return isOffscreenJpegSupported;
}

function applyManualAdjustmentsWorker(data, w, h, adj) {
    if (!adj) return;
    const { brightness = 0, contrast = 0, sharpness = 0, saturation = 0 } = adj;
    if (brightness === 0 && contrast === 0 && sharpness === 0 && saturation === 0) return;

    // 1. Sharpness (3x3 Laplacian unsharp mask)
    if (sharpness > 0) {
        const k = (sharpness / 100) * 0.8;
        const copy = new Uint8ClampedArray(data);
        for (let y = 1; y < h - 1; y++) {
            const rowIdx = y * w;
            const topRowIdx = (y - 1) * w;
            const bottomRowIdx = (y + 1) * w;
            for (let x = 1; x < w - 1; x++) {
                const idx = (rowIdx + x) * 4;
                const topIdx = (topRowIdx + x) * 4;
                const botIdx = (bottomRowIdx + x) * 4;
                const leftIdx = (rowIdx + (x - 1)) * 4;
                const rightIdx = (rowIdx + (x + 1)) * 4;

                for (let c = 0; c < 3; c++) {
                    const center = copy[idx + c];
                    const neighborSum = copy[topIdx + c] + copy[botIdx + c] + copy[leftIdx + c] + copy[rightIdx + c];
                    const diff = (center * 4) - neighborSum;
                    const val = center + k * diff;
                    data[idx + c] = val < 0 ? 0 : (val > 255 ? 255 : val);
                }
            }
        }
    }

    // 2. Saturation
    if (saturation !== 0) {
        const sFactor = 1 + (saturation / 100);
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const gray = 0.299 * r + 0.587 * g + 0.114 * b;
            const nr = gray + sFactor * (r - gray);
            const ng = gray + sFactor * (g - gray);
            const nb = gray + sFactor * (b - gray);
            data[i] = nr < 0 ? 0 : (nr > 255 ? 255 : nr);
            data[i + 1] = ng < 0 ? 0 : (ng > 255 ? 255 : ng);
            data[i + 2] = nb < 0 ? 0 : (nb > 255 ? 255 : nb);
        }
    }

    // 3. Contrast & Brightness combined via precomputed 256-byte LUT
    if (contrast !== 0 || brightness !== 0) {
        const lut = new Uint8Array(256);
        const cFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
        const bAdd = brightness * 2.55;
        for (let i = 0; i < 256; i++) {
            let val = cFactor * (i - 128) + 128 + bAdd;
            lut[i] = val < 0 ? 0 : (val > 255 ? 255 : Math.round(val));
        }

        for (let i = 0; i < data.length; i += 4) {
            data[i] = lut[data[i]];
            data[i + 1] = lut[data[i + 1]];
            data[i + 2] = lut[data[i + 2]];
        }
    }
}

self.onmessage = async function(e) {
    const { id, filter, width, height, buffer, sentAt, encodeJpeg, quality, encode1BitFlate, forPdf, thresholdC, brightnessAmount, manualAdjustments } = e.data;
    const workerStart = performance.now();
    const w = Math.floor(width);
    const h = Math.floor(height);
    const data = new Uint8ClampedArray(buffer);

    if (filter === 'adaptive-threshold' && manualAdjustments) {
        applyManualAdjustmentsWorker(data, w, h, manualAdjustments);
    }

    if (filter === 'grayscale') {
        for (let i = 0; i < data.length; i += 4) {
            const gray = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
            data[i] = data[i + 1] = data[i + 2] = gray;
        }
    } else if (filter === 'adaptive-threshold') {
        const totalPixels = w * h;
        const grayValues = new Uint8Array(totalPixels);
        for (let i = 0, g = 0; i < data.length; i += 4, g++) {
            grayValues[g] = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        }

        const stride = w + 1;
        const integralSize = (w + 1) * (h + 1);
        const integral = totalPixels > 16000000 ? new Float64Array(integralSize) : new Uint32Array(integralSize);

        for (let y = 0; y < h; y++) {
            let rowSum = 0;
            const rowOffset = (y + 1) * stride;
            const prevRowOffset = y * stride;
            const grayOffset = y * w;
            for (let x = 0; x < w; x++) {
                rowSum += grayValues[grayOffset + x];
                integral[rowOffset + (x + 1)] = integral[prevRowOffset + (x + 1)] + rowSum;
            }
        }

        const windowSize = 15;
        const halfWindow = Math.floor(windowSize / 2);
        const C = (typeof thresholdC === 'number' && !isNaN(thresholdC)) ? thresholdC : 7;

        const rowStride = Math.ceil(w / 8);
        const bitPacked = encode1BitFlate ? new Uint8Array(rowStride * h) : null;
        if (bitPacked) {
            bitPacked.fill(0xFF); // Default to white (1) in PDF DeviceGray
        }

        for (let y = 0; y < h; y++) {
            const y1 = y > halfWindow ? y - halfWindow : 0;
            const y2 = (y + halfWindow + 1) < h ? (y + halfWindow + 1) : h;
            const rowIdx = y * w;
            const y1Offset = y1 * stride;
            const y2Offset = y2 * stride;
            const bitRowOffset = y * rowStride;

            for (let x = 0; x < w; x++) {
                const x1 = x > halfWindow ? x - halfWindow : 0;
                const x2 = (x + halfWindow + 1) < w ? (x + halfWindow + 1) : w;

                const count = (x2 - x1) * (y2 - y1);
                const sum = integral[y2Offset + x2] - integral[y1Offset + x2] - integral[y2Offset + x1] + integral[y1Offset + x1];

                const localMean = sum / count;
                const pixelGray = grayValues[rowIdx + x];
                const isBlack = pixelGray < (localMean - C);
                const val = isBlack ? 0 : 255;

                const idx = (rowIdx + x) * 4;
                data[idx] = val;
                data[idx + 1] = val;
                data[idx + 2] = val;

                if (bitPacked && isBlack) {
                    // PDF DeviceGray: 0 is black, 1 is white. Clear bit to 0 for black.
                    bitPacked[bitRowOffset + (x >> 3)] &= ~(1 << (7 - (x & 7)));
                }
            }
        }

        if (encode1BitFlate && bitPacked) {
            const filterEnd = performance.now();
            const encodeStart = performance.now();
            const flateBytes = await compressDeflate(bitPacked);
            const encodeEnd = performance.now();
            const workerEnd = performance.now();

            if (flateBytes) {
                self.postMessage({
                    id,
                    is1BitFlate: true,
                    isCompressed: true,
                    flateBuffer: flateBytes.buffer,
                    width: w,
                    height: h,
                    sentAt,
                    workerStart,
                    filterEnd,
                    encodeStart,
                    encodeEnd,
                    workerEnd
                }, [flateBytes.buffer]);
                return;
            } else {
                self.postMessage({
                    id,
                    is1BitFlate: true,
                    isCompressed: false,
                    flateBuffer: bitPacked.buffer,
                    width: w,
                    height: h,
                    sentAt,
                    workerStart,
                    filterEnd,
                    encodeStart,
                    encodeEnd,
                    workerEnd
                }, [bitPacked.buffer]);
                return;
            }
        }
    } else if (filter === 'high-contrast') {
        const factor = 1.3;
        for (let i = 0; i < data.length; i += 4) {
            const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            let enhanced = factor * (gray - 128) + 128;
            enhanced = enhanced < 0 ? 0 : (enhanced > 255 ? 255 : enhanced);
            data[i] = data[i + 1] = data[i + 2] = enhanced | 0;
        }
    } else if (filter === 'invert') {
        for (let i = 0; i < data.length; i += 4) {
            data[i] = 255 - data[i];
            data[i + 1] = 255 - data[i + 1];
            data[i + 2] = 255 - data[i + 2];
        }
    } else if (filter === 'sepia') {
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2];
            data[i] = Math.min(255, (r * 0.393) + (g * 0.769) + (b * 0.189));
            data[i + 1] = Math.min(255, (r * 0.349) + (g * 0.686) + (b * 0.168));
            data[i + 2] = Math.min(255, (r * 0.272) + (g * 0.534) + (b * 0.131));
        }
    } else if (filter === 'brightness') {
        const amount = (typeof brightnessAmount === 'number' && !isNaN(brightnessAmount)) ? brightnessAmount : 40;
        for (let i = 0; i < data.length; i += 4) {
            data[i] = Math.min(255, data[i] + Math.round(amount * (data[i] / 255)));
            data[i + 1] = Math.min(255, data[i + 1] + Math.round(amount * (data[i + 1] / 255)));
            data[i + 2] = Math.min(255, data[i + 2] + Math.round(amount * (data[i + 2] / 255)));
        }
    } else if (filter === 'vibrant') {
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const delta = max - min;
            if (delta > 0) {
                const saturation = 1.5;
                const avg = (r + g + b) / 3;
                data[i] = Math.max(0, Math.min(255, avg + (r - avg) * saturation));
                data[i + 1] = Math.max(0, Math.min(255, avg + (g - avg) * saturation));
                data[i + 2] = Math.max(0, Math.min(255, avg + (b - avg) * saturation));
            }
        }
    } else if (filter === 'print-bw') {
        const gamma = 1.4;
        const lut = new Uint8Array(256);
        for (let i = 0; i < 256; i++) {
            lut[i] = Math.round(255 * Math.pow(i / 255, gamma));
        }
        for (let i = 0; i < data.length; i += 4) {
            const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            const enhanced = lut[Math.floor(gray)];
            data[i] = data[i + 1] = data[i + 2] = enhanced;
        }
    }

    if (filter !== 'adaptive-threshold' && manualAdjustments) {
        applyManualAdjustmentsWorker(data, w, h, manualAdjustments);
    }

    const filterEnd = performance.now();

    // Document-appropriate encoding for PDF exports
    if (forPdf) {
        let isGrayscale = (filter === 'grayscale' || filter === 'print-bw' || filter === 'high-contrast');
        if (!isGrayscale) {
            let gray = true;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2]) {
                    gray = false;
                    break;
                }
            }
            isGrayscale = gray;
        }

        if (isGrayscale) {
            // 8-bit DeviceGray lossless Flate encoding (over 50% smaller than 3-channel JPEG, 100% lossless)
            const grayBytes = new Uint8Array(w * h);
            for (let i = 0, g = 0; i < data.length; i += 4, g++) {
                grayBytes[g] = data[i];
            }
            const encodeStart = performance.now();
            const flateBytes = await compressDeflate(grayBytes);
            const encodeEnd = performance.now();
            const workerEnd = performance.now();

            if (flateBytes) {
                self.postMessage({
                    id,
                    isFlate: true,
                    isCompressed: true,
                    colorSpace: 'DeviceGray',
                    bitsPerComponent: 8,
                    flateBuffer: flateBytes.buffer,
                    width: w,
                    height: h,
                    sentAt,
                    workerStart,
                    filterEnd,
                    encodeStart,
                    encodeEnd,
                    workerEnd
                }, [flateBytes.buffer]);
                return;
            } else {
                self.postMessage({
                    id,
                    isFlate: true,
                    isCompressed: false,
                    colorSpace: 'DeviceGray',
                    bitsPerComponent: 8,
                    flateBuffer: grayBytes.buffer,
                    width: w,
                    height: h,
                    sentAt,
                    workerStart,
                    filterEnd,
                    encodeStart,
                    encodeEnd,
                    workerEnd
                }, [grayBytes.buffer]);
                return;
            }
        } else {
            // 24-bit DeviceRGB Flate encoding for color documents
            const rgbBytes = new Uint8Array(w * h * 3);
            for (let i = 0, rgb = 0; i < data.length; i += 4, rgb += 3) {
                rgbBytes[rgb] = data[i];
                rgbBytes[rgb + 1] = data[i + 1];
                rgbBytes[rgb + 2] = data[i + 2];
            }
            const encodeStart = performance.now();
            const flateBytes = await compressDeflate(rgbBytes);
            const encodeEnd = performance.now();
            const workerEnd = performance.now();

            if (flateBytes && flateBytes.length <= 800000) {
                self.postMessage({
                    id,
                    isFlate: true,
                    isCompressed: true,
                    colorSpace: 'DeviceRGB',
                    bitsPerComponent: 8,
                    flateBuffer: flateBytes.buffer,
                    width: w,
                    height: h,
                    sentAt,
                    workerStart,
                    filterEnd,
                    encodeStart,
                    encodeEnd,
                    workerEnd
                }, [flateBytes.buffer]);
                return;
            }
        }
    }

    // In-worker JPEG encoding via OffscreenCanvas
    if (encodeJpeg) {
        const canUseOffscreen = await checkOffscreenJpegSupport();
        if (canUseOffscreen) {
            try {
                const encodeStart = performance.now();
                const offscreen = new OffscreenCanvas(w, h);
                const ctx = offscreen.getContext('2d');
                if (ctx) {
                    const imgData = new ImageData(data, w, h);
                    ctx.putImageData(imgData, 0, 0);
                    const blob = await offscreen.convertToBlob({ type: 'image/jpeg', quality: quality || 0.85 });
                    if (blob) {
                        const jpegBuffer = await blob.arrayBuffer();
                        const encodeEnd = performance.now();
                        const workerEnd = performance.now();
                        offscreen.width = 0;
                        offscreen.height = 0;
                        self.postMessage({
                            id,
                            jpegBuffer,
                            sentAt,
                            workerStart,
                            filterEnd,
                            encodeStart,
                            encodeEnd,
                            workerEnd
                        }, [jpegBuffer]);
                        return;
                    }
                }
            } catch (err) {
                // If encoding throws (e.g. OOM), fall back to raw buffer
            }
        }
    }

    const workerEnd = performance.now();
    self.postMessage({
        id,
        buffer: data.buffer,
        sentAt,
        workerStart,
        filterEnd,
        workerEnd,
        fallback: !!encodeJpeg
    }, [data.buffer]);
};
`;

export interface SavePhaseTimings {
    totalSaveMs: number;
    thumbnailCaptureMs: number;
    pdfLoadingParsingMs: number;
    pageRenderingMs: number;
    filterWorkerCommMs: number;
    filterComputeMs: number;
    imageEncodingMs: number;
    encodingSyncCallMs: number;        // Main-thread synchronous blocking time inside call
    encodingAsyncWaitMs: number;       // Asynchronous latency waiting for browser encode callback
    encodingBufferConvertMs: number;   // Reading blob.arrayBuffer()
    encodingMethod: string;            // 'canvas.toBlob' vs 'toDataURL_fallback'
    pdfEmbeddingMs: number;
    pdfSerializationMs: number;
    vectorCopyMs: number;
    eventLoopYieldWaitMs: number;      // Macro-task delays awaiting setTimeout(r, 0)
    progressCallbackMs: number;        // onProgress callbacks (including Angular detectChanges)
    cacheEvictionMs: number;           // Evicting pageImageCache entries
    binaryFileWriteMs: number;
    dbCatalogUpdateMs: number;
    pageResolutionMs: number;
    unaccountedGapMs: number;          // Any uninstrumented gap (totalSaveMs - sum of parts)
    pageCount: number;
    pagesWithFilters: number;
    pagesUnfiltered: number;
    activeFilterType: string;
    documentName: string;
    outputSizeBytes: number;
    isExistingDocUpdate: boolean;
    vectorPathUsed: boolean;
    rasterFilterPathUsed: boolean;
}

@Injectable({
    providedIn: 'root'
})
export class DocumentProcessingService implements OnDestroy {

    // File size limits (50MB)
    private readonly MAX_FILE_SIZE = 50 * 1024 * 1024;
    // PDF page limits
    private readonly MAX_PDF_PAGES = 100;

    private edgeDetectionService = inject(EdgeDetectionService);
    public deviceCapabilityService = inject(DeviceCapabilityService);

    // State management
    private _documents: ScannedDocument[] = [];
    private _isCatalogLoaded = false;
    private _catalogLoadStatus: CatalogLoadStatus = 'clean_install';
    private _processingState: ProcessingState | null = null;
    private _activeDocument: ActiveDocumentState | null = null;
    private _edgeDetectionState: EdgeDetectionState | null = null;

    get isCatalogLoaded(): boolean {
        return this._isCatalogLoaded;
    }

    get catalogLoadStatus(): CatalogLoadStatus {
        return this._catalogLoadStatus;
    }

    // Bounded memory cache for loaded page images (avoids keeping all full-res pages in RAM)
    private pageImageCache = new BoundedMemoryCache<string, string>({ maxEntries: 4 });
    // Track temporary session files created for large multi-page scans / PDF extractions
    private tempSessionFiles = new Set<string>();
    // Track temporary blob URLs created for session imports
    private tempBlobUrls = new Set<string>();

    public registerTempBlobUrl(url: string): void {
        if (url && url.startsWith('blob:')) {
            this.tempBlobUrls.add(url);
        }
    }

    // Active PDF session for virtualized, on-demand PDF page rendering (handles 1,000+ page PDFs)
    public activePdfSession: {
        pdf: pdfjsLib.PDFDocumentProxy;
        totalPages: number;
        base64Data?: string;
        password?: string;
        wasPasswordProtected?: boolean;
    } | null = null;

    // Dedicated background Web Worker for heavy image filters (off UI thread)
    private filterWorker?: Worker;
    private filterWorkerBlobUrl?: string;
    private nextFilterWorkerId = 0;
    private filterWorkerCallbacks = new Map<number, {
        resolve: (data: {
            jpegBytes?: Uint8Array;
            flateBytes?: Uint8Array;
            is1BitFlate?: boolean;
            isFlate?: boolean;
            colorSpace?: string;
            bitsPerComponent?: number;
            isCompressed?: boolean;
            width?: number;
            height?: number;
            imageData?: ImageData;
            fallback: boolean;
        }) => void;
        reject: (err: any) => void;
        width: number;
        height: number;
    }>();
    private activeExportProgress?: (progress: { page: number; total: number; percentage: number }) => void;
    private activeExportAbortSignal?: AbortSignal;

    public setExportProgressCallback(cb?: ((progress: { page: number; total: number; percentage: number }) => void) | null): void {
        this.activeExportProgress = cb || undefined;
    }

    public setExportAbortSignal(signal?: AbortSignal | null): void {
        this.activeExportAbortSignal = signal || undefined;
    }

    // High-resolution save workflow timing instrumentation
    public lastSaveMetrics: SavePhaseTimings | null = null;
    public currentSaveMetrics: SavePhaseTimings | null = null;

    public startSaveMetrics(docName: string, isExisting: boolean): SavePhaseTimings {
        this.currentSaveMetrics = {
            totalSaveMs: 0,
            thumbnailCaptureMs: 0,
            pdfLoadingParsingMs: 0,
            pageRenderingMs: 0,
            filterWorkerCommMs: 0,
            filterComputeMs: 0,
            imageEncodingMs: 0,
            encodingSyncCallMs: 0,
            encodingAsyncWaitMs: 0,
            encodingBufferConvertMs: 0,
            encodingMethod: 'none',
            pdfEmbeddingMs: 0,
            pdfSerializationMs: 0,
            vectorCopyMs: 0,
            eventLoopYieldWaitMs: 0,
            progressCallbackMs: 0,
            cacheEvictionMs: 0,
            binaryFileWriteMs: 0,
            dbCatalogUpdateMs: 0,
            pageResolutionMs: 0,
            unaccountedGapMs: 0,
            pageCount: 0,
            pagesWithFilters: 0,
            pagesUnfiltered: 0,
            activeFilterType: 'none',
            documentName: docName,
            outputSizeBytes: 0,
            isExistingDocUpdate: isExisting,
            vectorPathUsed: false,
            rasterFilterPathUsed: false
        };
        return this.currentSaveMetrics;
    }

    public finalizeAndLogSaveMetrics(): SavePhaseTimings | null {
        if (!this.currentSaveMetrics) return null;
        const m = this.currentSaveMetrics;

        const accounted = m.thumbnailCaptureMs
            + m.pdfLoadingParsingMs
            + m.pageRenderingMs
            + m.filterComputeMs
            + m.filterWorkerCommMs
            + m.imageEncodingMs
            + m.pdfEmbeddingMs
            + m.vectorCopyMs
            + m.pdfSerializationMs
            + m.eventLoopYieldWaitMs
            + m.progressCallbackMs
            + m.cacheEvictionMs
            + m.binaryFileWriteMs
            + m.dbCatalogUpdateMs
            + m.pageResolutionMs;

        m.unaccountedGapMs = Math.max(0, m.totalSaveMs - accounted);
        this.lastSaveMetrics = { ...m };

        const pct = (val: number) => m.totalSaveMs > 0 ? ((val / m.totalSaveMs) * 100).toFixed(1) : '0.0';
        const pathName = m.vectorPathUsed && m.rasterFilterPathUsed
            ? 'HYBRID (Vector Copy + Raster Filter)'
            : m.vectorPathUsed
                ? 'VECTOR-COPY (Native PDF stream copy)'
                : 'RASTER-FILTER (Render + Web Worker + JPEG Encode)';

        console.log(`
================================================================================
                    DOCSCAN REAL SAVE WORKFLOW TIMING REPORT
================================================================================
Document Name:              ${m.documentName}
Total Document Pages:       ${m.pageCount}
Pages With Filters:         ${m.pagesWithFilters}
Pages Unfiltered:           ${m.pagesUnfiltered}
Execution Path:             ${pathName}
Encoding Method:            ${m.encodingMethod}
Output File Size:           ${(m.outputSizeBytes / 1024).toFixed(1)} KB (${(m.outputSizeBytes / (1024 * 1024)).toFixed(2)} MB)

--------------------------------------------------------------------------------
OPERATION                                      DURATION (ms)      % OF TOTAL
--------------------------------------------------------------------------------
1. Thumbnail Capture (UI preview):             ${m.thumbnailCaptureMs.toFixed(1).padStart(8)} ms        (${pct(m.thumbnailCaptureMs).padStart(5)}%)
2. PDF Loading & Page Parsing:                 ${m.pdfLoadingParsingMs.toFixed(1).padStart(8)} ms        (${pct(m.pdfLoadingParsingMs).padStart(5)}%)
3. Page Rendering (PDF.js / Canvas):           ${m.pageRenderingMs.toFixed(1).padStart(8)} ms        (${pct(m.pageRenderingMs).padStart(5)}%)
4. Filter Processing (Worker compute):         ${m.filterComputeMs.toFixed(1).padStart(8)} ms        (${pct(m.filterComputeMs).padStart(5)}%)
5. Worker Communication & Transfer:            ${m.filterWorkerCommMs.toFixed(1).padStart(8)} ms        (${pct(m.filterWorkerCommMs).padStart(5)}%)
6. Image Encoding (Total):                     ${m.imageEncodingMs.toFixed(1).padStart(8)} ms        (${pct(m.imageEncodingMs).padStart(5)}%)
   - Main-Thread Sync Call Blocking:           ${m.encodingSyncCallMs.toFixed(1).padStart(8)} ms        (${pct(m.encodingSyncCallMs).padStart(5)}%)
   - Asynchronous Wait / Browser Encode:       ${m.encodingAsyncWaitMs.toFixed(1).padStart(8)} ms        (${pct(m.encodingAsyncWaitMs).padStart(5)}%)
   - Buffer Conversion (blob.arrayBuffer):     ${m.encodingBufferConvertMs.toFixed(1).padStart(8)} ms        (${pct(m.encodingBufferConvertMs).padStart(5)}%)
7. PDF Embedding (embedJpg & draw):            ${m.pdfEmbeddingMs.toFixed(1).padStart(8)} ms        (${pct(m.pdfEmbeddingMs).padStart(5)}%)
8. Vector Copy (copyPages):                    ${m.vectorCopyMs.toFixed(1).padStart(8)} ms        (${pct(m.vectorCopyMs).padStart(5)}%)
9. Event Loop Yield Wait (setTimeout 0):       ${m.eventLoopYieldWaitMs.toFixed(1).padStart(8)} ms        (${pct(m.eventLoopYieldWaitMs).padStart(5)}%)
10. Progress UI & Angular detectChanges:       ${m.progressCallbackMs.toFixed(1).padStart(8)} ms        (${pct(m.progressCallbackMs).padStart(5)}%)
11. Page Cache Eviction:                       ${m.cacheEvictionMs.toFixed(1).padStart(8)} ms        (${pct(m.cacheEvictionMs).padStart(5)}%)
12. PDF Serialization (pdfDoc.save()):         ${m.pdfSerializationMs.toFixed(1).padStart(8)} ms        (${pct(m.pdfSerializationMs).padStart(5)}%)
13. Binary File Writing (Filesystem):          ${m.binaryFileWriteMs.toFixed(1).padStart(8)} ms        (${pct(m.binaryFileWriteMs).padStart(5)}%)
14. Document DB Update (Catalog JSON):         ${m.dbCatalogUpdateMs.toFixed(1).padStart(8)} ms        (${pct(m.dbCatalogUpdateMs).padStart(5)}%)
15. Page Resolution / Disk Reads:              ${m.pageResolutionMs.toFixed(1).padStart(8)} ms        (${pct(m.pageResolutionMs).padStart(5)}%)
16. Unaccounted Loop/Call Gap:                 ${m.unaccountedGapMs.toFixed(1).padStart(8)} ms        (${pct(m.unaccountedGapMs).padStart(5)}%)
--------------------------------------------------------------------------------
TOTAL REAL SAVE DURATION:                      ${m.totalSaveMs.toFixed(1).padStart(8)} ms        (100.0%)
================================================================================
`);
        return this.lastSaveMetrics;
    }

    /**
     * Determines whether an error thrown by PDF.js indicates that the PDF requires a password to open.
     */
    public isPasswordRequiredError(error: any): boolean {
        if (!error) return false;
        if (error.name === 'PasswordException') {
            const needCode = (pdfjsLib as any).PasswordResponses?.NEED_PASSWORD ?? 1;
            return error.code === needCode || error.code === 1 || !error.code;
        }
        const msg = (error.message || '').toLowerCase();
        return msg.includes('need password') || msg.includes('password required') || msg.includes('no password given');
    }

    /**
     * Determines whether an error thrown by PDF.js indicates an incorrect password was entered.
     */
    public isIncorrectPasswordError(error: any): boolean {
        if (!error) return false;
        if (error.name === 'PasswordException') {
            const incorrectCode = (pdfjsLib as any).PasswordResponses?.INCORRECT_PASSWORD ?? 2;
            return error.code === incorrectCode || error.code === 2;
        }
        const msg = (error.message || '').toLowerCase();
        return msg.includes('incorrect password') || msg.includes('bad password');
    }

    /**
     * General check for any PasswordException.
     */
    public isPasswordException(error: any): boolean {
        return this.isPasswordRequiredError(error) || this.isIncorrectPasswordError(error);
    }

    /**
     * Checks if the error indicates unsupported encryption / security handler.
     */
    public isUnsupportedEncryptionError(error: any): boolean {
        if (!error) return false;
        const msg = (error.message || '').toLowerCase();
        return (msg.includes('unsupported') && (msg.includes('encrypt') || msg.includes('crypt') || msg.includes('security')))
            || msg.includes('unknown security handler')
            || msg.includes('crypt filter');
    }

    /**
     * Checks if the error indicates a corrupted or invalid PDF file.
     */
    public isCorruptedPdfError(error: any): boolean {
        if (!error) return false;
        if (error.name === 'InvalidPDFException') return true;
        const msg = (error.message || '').toLowerCase();
        return msg.includes('invalid pdf') || msg.includes('corrupted') || msg.includes('bad xref') || msg.includes('format error');
    }

    public async savePageToTempCache(dataUrl: string): Promise<string> {
        const tempFile = `temp_page_${Date.now()}_${Math.floor(Math.random() * 10000)}.jpg`;
        await Filesystem.writeFile({
            path: tempFile,
            data: dataUrl,
            directory: Directory.Cache
        });
        this.registerTempFile(tempFile);
        return tempFile;
    }

    private getOrCreateFilterWorker(): Worker | null {
        if (typeof Worker === 'undefined') {
            return null;
        }
        if (this.filterWorker) {
            return this.filterWorker;
        }
        try {
            const blob = new Blob([FILTER_WORKER_SCRIPT], { type: 'application/javascript' });
            this.filterWorkerBlobUrl = URL.createObjectURL(blob);
            this.filterWorker = new Worker(this.filterWorkerBlobUrl);

            this.filterWorker.onmessage = (e: MessageEvent) => {
                if (e.data && e.data.id !== undefined) {
                    const cb = this.filterWorkerCallbacks.get(e.data.id);
                    if (cb) {
                        this.filterWorkerCallbacks.delete(e.data.id);
                        const recvAt = performance.now();
                        const filterComputeMs = (e.data.filterEnd && e.data.workerStart) ? (e.data.filterEnd - e.data.workerStart) :
                                               ((e.data.workerEnd && e.data.workerStart) ? (e.data.workerEnd - e.data.workerStart) : 0);
                        const encodeMs = (e.data.encodeEnd && e.data.encodeStart) ? (e.data.encodeEnd - e.data.encodeStart) : 0;
                        const workerCommMs = (e.data.sentAt) ? Math.max(0, (recvAt - e.data.sentAt) - (filterComputeMs + encodeMs)) : 0;

                        if (this.currentSaveMetrics) {
                            this.currentSaveMetrics.filterComputeMs += filterComputeMs;
                            this.currentSaveMetrics.filterWorkerCommMs += workerCommMs;
                            if (encodeMs > 0) {
                                this.currentSaveMetrics.imageEncodingMs += encodeMs;
                                this.currentSaveMetrics.encodingMethod = e.data.is1BitFlate ? 'worker.1bitFlate' : (e.data.isFlate ? 'worker.flate' : 'worker.offscreenCanvas');
                            }
                        }

                        if (e.data.is1BitFlate && e.data.flateBuffer) {
                            cb.resolve({
                                flateBytes: new Uint8Array(e.data.flateBuffer),
                                is1BitFlate: true,
                                isFlate: true,
                                colorSpace: 'DeviceGray',
                                bitsPerComponent: 1,
                                isCompressed: !!e.data.isCompressed,
                                width: e.data.width || cb.width,
                                height: e.data.height || cb.height,
                                fallback: false
                            });
                        } else if (e.data.isFlate && e.data.flateBuffer) {
                            cb.resolve({
                                flateBytes: new Uint8Array(e.data.flateBuffer),
                                is1BitFlate: false,
                                isFlate: true,
                                colorSpace: e.data.colorSpace || 'DeviceGray',
                                bitsPerComponent: e.data.bitsPerComponent || 8,
                                isCompressed: !!e.data.isCompressed,
                                width: e.data.width || cb.width,
                                height: e.data.height || cb.height,
                                fallback: false
                            });
                        } else if (e.data.jpegBuffer) {
                            cb.resolve({
                                jpegBytes: new Uint8Array(e.data.jpegBuffer),
                                fallback: false
                            });
                        } else {
                            const resultData = new ImageData(
                                new Uint8ClampedArray(e.data.buffer),
                                cb.width,
                                cb.height
                            );
                            cb.resolve({
                                imageData: resultData,
                                fallback: !!e.data.fallback
                            });
                        }
                    }
                }
            };

            this.filterWorker.onerror = (err: any) => {
                console.warn('[DocProcessingService] Worker error:', err);
                for (const [, cb] of this.filterWorkerCallbacks) {
                    cb.reject(err);
                }
                this.filterWorkerCallbacks.clear();
            };

            return this.filterWorker;
        } catch (e) {
            console.warn('[DocProcessingService] Could not initialize Filter Web Worker, using main-thread fallback:', e);
            return null;
        }
    }

    ngOnDestroy() {
        if (this.filterWorker) {
            this.filterWorker.terminate();
            this.filterWorker = undefined;
        }
        this.filterWorkerCallbacks.clear();
        if (this.filterWorkerBlobUrl) {
            URL.revokeObjectURL(this.filterWorkerBlobUrl);
            this.filterWorkerBlobUrl = undefined;
        }
        this.closePdfSession();
    }

    // Native Storage Export abstraction for Android SAF and MediaStore
    public nativeStorage = {
        exportWithSAF: (options: any) => NativeStorageExport.exportWithSAF(options),
        exportToMediaStore: (options: any) => NativeStorageExport.exportToMediaStore(options)
    };

    // Filesystem abstraction enabling atomic verification and deterministic test isolation
    public fs = {
        readFile: (options: any) => Filesystem.readFile(options),
        writeFile: (options: any) => Filesystem.writeFile(options),
        deleteFile: (options: any) => Filesystem.deleteFile(options),
        stat: (options: any) => Filesystem.stat(options),
        rename: (options: any) => Filesystem.rename(options),
        readdir: (options: any) => Filesystem.readdir(options),
        getUri: (options: any) => Filesystem.getUri(options),
        checkPermissions: () => Filesystem.checkPermissions(),
        requestPermissions: () => Filesystem.requestPermissions()
    };

    constructor() {
        this.adaptCacheLimits();
        this.loadProcessingState();
        this.cleanupOrphanedTempFiles();
    }

    /**
     * Dynamically adjusts bounded cache size based on real-time device memory capabilities
     */
    public adaptCacheLimits(): void {
        const config = this.deviceCapabilityService.getAdaptiveConfig();
        this.pageImageCache.setMaxEntries(config.maxCacheEntries);
    }

    /**
     * Opens an active PDF.js session for virtual on-demand page and thumbnail rendering
     */
    async openPdfSession(base64Data: string, password?: string): Promise<{ totalPages: number }> {
        await this.closePdfSession();
        const binaryString = atob(base64Data.split(',')[1] || base64Data);
        const len = binaryString.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }

        const pdf = await pdfjsLib.getDocument({
            data: bytes.buffer,
            password
        }).promise;
        this.activePdfSession = {
            pdf,
            totalPages: pdf.numPages,
            base64Data,
            password,
            wasPasswordProtected: !!password
        };
        return { totalPages: pdf.numPages };
    }

    /**
     * Closes the active PDF session and frees all PDF.js memory
     */
    async closePdfSession(): Promise<void> {
        if (this.activePdfSession) {
            try {
                if (this.activePdfSession.pdf) {
                    await this.activePdfSession.pdf.cleanup();
                    await this.activePdfSession.pdf.destroy();
                }
            } catch (e) {
                console.warn('PDF session cleanup error:', e);
            }
            this.activePdfSession = null;
        }
    }

    /**
     * Renders a specific page from the active PDF session on demand
     */
    async renderPdfSessionPage(pageNum: number, scale?: number, quality: number = 0.95): Promise<string> {
        if (!this.activePdfSession || pageNum < 1 || pageNum > this.activePdfSession.totalPages) {
            return '';
        }
        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const targetScale = scale ?? config.exportScale;

        const page = await this.activePdfSession.pdf.getPage(pageNum);
        try {
            let viewport = page.getViewport({ scale: targetScale });
            const maxDim = 2500;
            if (viewport.width > maxDim || viewport.height > maxDim) {
                const adjustedScale = Math.min(maxDim / (viewport.width / targetScale), maxDim / (viewport.height / targetScale));
                viewport = page.getViewport({ scale: adjustedScale });
            }

            const canvas = document.createElement('canvas');
            try {
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                const context = canvas.getContext('2d')!;
                await page.render({ canvasContext: context, viewport, canvas }).promise;
                return canvas.toDataURL('image/jpeg', quality);
            } finally {
                releaseCanvas(canvas);
            }
        } finally {
            page.cleanup();
        }
    }

    /**
     * Renders a lightweight thumbnail for a specific page from the active PDF session
     */
    async renderPdfSessionThumbnail(pageNum: number, maxWidth?: number, quality?: number): Promise<string> {
        if (!this.activePdfSession || pageNum < 1 || pageNum > this.activePdfSession.totalPages) {
            return '';
        }
        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const targetWidth = maxWidth ?? config.thumbnailResolution;
        const targetQuality = quality ?? config.thumbnailQuality;

        const page = await this.activePdfSession.pdf.getPage(pageNum);
        try {
            const unscaledViewport = page.getViewport({ scale: 1.0 });
            const scale = Math.min(1.0, targetWidth / unscaledViewport.width);
            const viewport = page.getViewport({ scale });

            const canvas = document.createElement('canvas');
            try {
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                const context = canvas.getContext('2d')!;
                await page.render({ canvasContext: context, viewport, canvas }).promise;
                return canvas.toDataURL('image/jpeg', targetQuality);
            } finally {
                releaseCanvas(canvas);
            }
        } finally {
            page.cleanup();
        }
    }

    /**
     * Renders and filters a PDF page directly on canvas, outputting JPEG bytes (Uint8Array).
     * Bypasses intermediate Base64 serialization and disk writes.
     */
    async renderAndFilterPdfPage(
        pageNum: number,
        filter: FilterType = 'original',
        scale?: number,
        quality: number = 0.85,
        forPdf: boolean = true,
        options?: FilterOptions
    ): Promise<Uint8Array | null> {
        if (!this.activePdfSession || pageNum < 1 || pageNum > this.activePdfSession.totalPages) {
            return null;
        }
        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const targetScale = scale ?? config.exportScale;

        const tGetPageStart = performance.now();
        const page = await this.activePdfSession.pdf.getPage(pageNum);
        if (this.currentSaveMetrics) {
            this.currentSaveMetrics.pdfLoadingParsingMs += performance.now() - tGetPageStart;
        }
        try {
            let viewport = page.getViewport({ scale: targetScale });
            const maxDim = 2500;
            if (viewport.width > maxDim || viewport.height > maxDim) {
                const adjustedScale = Math.min(maxDim / (viewport.width / targetScale), maxDim / (viewport.height / targetScale));
                viewport = page.getViewport({ scale: adjustedScale });
            }

            const intWidth = Math.floor(viewport.width);
            const intHeight = Math.floor(viewport.height);

            const canvas = document.createElement('canvas');
            try {
                canvas.width = intWidth;
                canvas.height = intHeight;
                const context = canvas.getContext('2d', { willReadFrequently: true })!;
                const tRenderStart = performance.now();
                await page.render({ canvasContext: context, viewport, canvas }).promise;
                if (this.currentSaveMetrics) {
                    this.currentSaveMetrics.pageRenderingMs += performance.now() - tRenderStart;
                    this.currentSaveMetrics.rasterFilterPathUsed = true;
                }

                const imgData = context.getImageData(0, 0, intWidth, intHeight);
                const isBinary = filter === 'adaptive-threshold';
                let workerResult: any = null;
                try {
                    workerResult = await this.applyFilterAndEncodeOffThread(imgData, filter, quality, true, forPdf && isBinary, forPdf, options);
                } catch (wErr) {
                    console.warn('[DocProcessingService] Worker failed in renderAndFilterPdfPage:', wErr);
                    workerResult = null;
                }

                if (workerResult && (workerResult.is1BitFlate || workerResult.isFlate) && workerResult.flateBytes) {
                    if (this.currentSaveMetrics && workerResult.fallback) {
                        this.currentSaveMetrics.encodingMethod = workerResult.is1BitFlate ? 'mainThread.1bitFlate' : 'mainThread.flate';
                    }
                    const flateRes = workerResult.flateBytes;
                    (flateRes as any).isFlate = true;
                    (flateRes as any).is1BitFlate = !!workerResult.is1BitFlate;
                    (flateRes as any).colorSpace = workerResult.colorSpace || 'DeviceGray';
                    (flateRes as any).bitsPerComponent = workerResult.bitsPerComponent || (workerResult.is1BitFlate ? 1 : 8);
                    (flateRes as any).isCompressed = workerResult.isCompressed !== false;
                    (flateRes as any).width = intWidth;
                    (flateRes as any).height = intHeight;
                    return flateRes;
                }

                if (forPdf) {
                    // Strict requirement: Never silently fall back to an unsuitable or lossy encoding
                    if (isBinary) {
                        try {
                            const fallbackImgData = context.getImageData(0, 0, intWidth, intHeight);
                            this.applyFilterToBuffer(fallbackImgData.data, intWidth, intHeight, 'adaptive-threshold', options);
                            const rowStride = Math.ceil(intWidth / 8);
                            const bitPacked = new Uint8Array(rowStride * intHeight);
                            bitPacked.fill(0xFF);
                            for (let y = 0; y < intHeight; y++) {
                                const rowOffset = y * rowStride;
                                const srcOffset = y * intWidth * 4;
                                for (let x = 0; x < intWidth; x++) {
                                    if (fallbackImgData.data[srcOffset + (x * 4)] === 0) {
                                        bitPacked[rowOffset + (x >> 3)] &= ~(1 << (7 - (x & 7)));
                                    }
                                }
                            }
                            const flateRes = bitPacked;
                            (flateRes as any).is1BitFlate = true;
                            (flateRes as any).isFlate = true;
                            (flateRes as any).colorSpace = 'DeviceGray';
                            (flateRes as any).bitsPerComponent = 1;
                            (flateRes as any).isCompressed = false;
                            (flateRes as any).width = intWidth;
                            (flateRes as any).height = intHeight;
                            if (this.currentSaveMetrics) {
                                this.currentSaveMetrics.encodingMethod = 'mainThread.1bitFlate';
                            }
                            return flateRes;
                        } catch (flateFallbackErr) {
                            throw new Error(`Failed to encode binary 1-bit Flate image for PDF page ${pageNum}: ${flateFallbackErr}`);
                        }
                    } else {
                        try {
                            const fallbackImgData = context.getImageData(0, 0, intWidth, intHeight);
                            if (filter !== 'original') {
                                this.applyFilterToBuffer(fallbackImgData.data, intWidth, intHeight, filter, options);
                            }
                            let isGrayscale = (filter === 'grayscale' || filter === 'print-bw' || filter === 'high-contrast');
                            if (!isGrayscale) {
                                let gray = true;
                                for (let i = 0; i < fallbackImgData.data.length; i += 4) {
                                    if (fallbackImgData.data[i] !== fallbackImgData.data[i + 1] || fallbackImgData.data[i + 1] !== fallbackImgData.data[i + 2]) {
                                        gray = false;
                                        break;
                                    }
                                }
                                isGrayscale = gray;
                            }
                            if (isGrayscale) {
                                const grayBytes = new Uint8Array(intWidth * intHeight);
                                for (let i = 0, g = 0; i < fallbackImgData.data.length; i += 4, g++) {
                                    grayBytes[g] = fallbackImgData.data[i];
                                }
                                const flateRes = grayBytes;
                                (flateRes as any).isFlate = true;
                                (flateRes as any).is1BitFlate = false;
                                (flateRes as any).colorSpace = 'DeviceGray';
                                (flateRes as any).bitsPerComponent = 8;
                                (flateRes as any).isCompressed = false;
                                (flateRes as any).width = intWidth;
                                (flateRes as any).height = intHeight;
                                if (this.currentSaveMetrics) {
                                    this.currentSaveMetrics.encodingMethod = 'mainThread.flate';
                                }
                                return flateRes;
                            } else {
                                const rgbBytes = new Uint8Array(intWidth * intHeight * 3);
                                for (let i = 0, rgb = 0; i < fallbackImgData.data.length; i += 4, rgb += 3) {
                                    rgbBytes[rgb] = fallbackImgData.data[i];
                                    rgbBytes[rgb + 1] = fallbackImgData.data[i + 1];
                                    rgbBytes[rgb + 2] = fallbackImgData.data[i + 2];
                                }
                                const flateRes = rgbBytes;
                                (flateRes as any).isFlate = true;
                                (flateRes as any).is1BitFlate = false;
                                (flateRes as any).colorSpace = 'DeviceRGB';
                                (flateRes as any).bitsPerComponent = 8;
                                (flateRes as any).isCompressed = false;
                                (flateRes as any).width = intWidth;
                                (flateRes as any).height = intHeight;
                                return flateRes;
                            }
                        } catch (fallbackErr) {
                            throw new Error(`Failed to encode Flate image for PDF page ${pageNum}: ${fallbackErr}`);
                        }
                    }
                }

                if (workerResult && workerResult.jpegBytes) {
                    return workerResult.jpegBytes;
                }

                // Fallback: If worker OffscreenCanvas encoding is unsupported or failed, encode on main thread
                if (workerResult && workerResult.imageData) {
                    context.putImageData(workerResult.imageData, 0, 0);
                }

                const tEncodeStart = performance.now();
                let syncCallMs = 0;
                let asyncWaitMs = 0;
                let bufferConvertMs = 0;

                if (canvas.toBlob) {
                    let tCallEnd = 0;
                    let tCallbackStart = 0;
                    const blob = await new Promise<Blob | null>(resolve => {
                        const tCallStart = performance.now();
                        canvas.toBlob((b) => {
                            tCallbackStart = performance.now();
                            resolve(b);
                        }, 'image/jpeg', quality);
                        tCallEnd = performance.now();
                        syncCallMs = tCallEnd - tCallStart;
                    });
                    asyncWaitMs = tCallbackStart > 0 ? (tCallbackStart - tCallEnd) : 0;

                    if (blob) {
                        const tBufStart = performance.now();
                        const buf = await blob.arrayBuffer();
                        bufferConvertMs = performance.now() - tBufStart;
                        const totalEncode = performance.now() - tEncodeStart;

                        if (this.currentSaveMetrics) {
                            this.currentSaveMetrics.imageEncodingMs += totalEncode;
                            this.currentSaveMetrics.encodingSyncCallMs += syncCallMs;
                            this.currentSaveMetrics.encodingAsyncWaitMs += asyncWaitMs;
                            this.currentSaveMetrics.encodingBufferConvertMs += bufferConvertMs;
                            this.currentSaveMetrics.encodingMethod = 'canvas.toBlob';
                        }
                        return new Uint8Array(buf);
                    }
                }

                // Fallback to toDataURL
                const tDataUrlStart = performance.now();
                const dataUrl = canvas.toDataURL('image/jpeg', quality);
                const binary = atob(dataUrl.split(',')[1]);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const dataUrlTotal = performance.now() - tDataUrlStart;

                if (this.currentSaveMetrics) {
                    this.currentSaveMetrics.imageEncodingMs += performance.now() - tEncodeStart;
                    this.currentSaveMetrics.encodingSyncCallMs += dataUrlTotal;
                    this.currentSaveMetrics.encodingMethod = 'toDataURL_fallback';
                }
                return bytes;
            } finally {
                releaseCanvas(canvas);
            }
        } finally {
            page.cleanup();
        }
    }

    /**
     * Renders and filters an image page directly, outputting JPEG bytes (Uint8Array).
     */
    async renderAndFilterImagePage(
        imageRef: string,
        filter: FilterType = 'original',
        quality: number = 0.85,
        forPdf: boolean = false,
        options?: FilterOptions
    ): Promise<Uint8Array | null> {
        let resolvedDataUrl = imageRef;
        if (!resolvedDataUrl.startsWith('data:')) {
            const loaded = await this.resolvePageDataUrl(imageRef);
            if (loaded) resolvedDataUrl = loaded;
            else return null;
        }

        if (filter === 'original') {
            const base64 = resolvedDataUrl.split(',')[1];
            const binary = atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return bytes;
        }

        return new Promise<Uint8Array | null>((resolve) => {
            const img = new Image();
            img.onload = async () => {
                const canvas = document.createElement('canvas');
                try {
                    const intWidth = Math.floor(img.naturalWidth || img.width);
                    const intHeight = Math.floor(img.naturalHeight || img.height);
                    canvas.width = intWidth;
                    canvas.height = intHeight;
                    const ctx = canvas.getContext('2d', { willReadFrequently: true });
                    if (!ctx) {
                        resolve(null);
                        return;
                    }
                    ctx.drawImage(img, 0, 0);
                    const imgData = ctx.getImageData(0, 0, intWidth, intHeight);
                    const isBinary = filter === 'adaptive-threshold';
                    let workerResult: any = null;
                    try {
                        workerResult = await this.applyFilterAndEncodeOffThread(imgData, filter, quality, true, forPdf && isBinary, forPdf, options);
                    } catch (wErr) {
                        console.warn('[DocProcessingService] Worker failed in renderAndFilterImagePage:', wErr);
                        workerResult = null;
                    }

                    if (workerResult && (workerResult.is1BitFlate || workerResult.isFlate) && workerResult.flateBytes) {
                        const flateRes = workerResult.flateBytes;
                        (flateRes as any).isFlate = true;
                        (flateRes as any).is1BitFlate = !!workerResult.is1BitFlate;
                        (flateRes as any).colorSpace = workerResult.colorSpace || 'DeviceGray';
                        (flateRes as any).bitsPerComponent = workerResult.bitsPerComponent || (workerResult.is1BitFlate ? 1 : 8);
                        (flateRes as any).isCompressed = workerResult.isCompressed !== false;
                        (flateRes as any).width = intWidth;
                        (flateRes as any).height = intHeight;
                        resolve(flateRes);
                        return;
                    }

                    if (forPdf) {
                        // Strict requirement: Never silently fall back to an unsuitable or lossy encoding
                        try {
                            const fallbackImgData = ctx.getImageData(0, 0, intWidth, intHeight);
                            this.applyFilterToBuffer(fallbackImgData.data, intWidth, intHeight, filter, options);
                            if (isBinary) {
                                const rowStride = Math.ceil(intWidth / 8);
                                const bitPacked = new Uint8Array(rowStride * intHeight);
                                bitPacked.fill(0xFF);
                                for (let y = 0; y < intHeight; y++) {
                                    const rowOffset = y * rowStride;
                                    const srcOffset = y * intWidth * 4;
                                    for (let x = 0; x < intWidth; x++) {
                                        if (fallbackImgData.data[srcOffset + (x * 4)] === 0) {
                                            bitPacked[rowOffset + (x >> 3)] &= ~(1 << (7 - (x & 7)));
                                        }
                                    }
                                }
                                const flateRes = bitPacked;
                                (flateRes as any).is1BitFlate = true;
                                (flateRes as any).isFlate = true;
                                (flateRes as any).colorSpace = 'DeviceGray';
                                (flateRes as any).bitsPerComponent = 1;
                                (flateRes as any).isCompressed = false;
                                (flateRes as any).width = intWidth;
                                (flateRes as any).height = intHeight;
                                resolve(flateRes);
                                return;
                            } else {
                                let isGrayscale = (filter === 'grayscale' || filter === 'print-bw' || filter === 'high-contrast');
                                if (!isGrayscale) {
                                    let gray = true;
                                    for (let i = 0; i < fallbackImgData.data.length; i += 4) {
                                        if (fallbackImgData.data[i] !== fallbackImgData.data[i + 1] || fallbackImgData.data[i + 1] !== fallbackImgData.data[i + 2]) {
                                            gray = false;
                                            break;
                                        }
                                    }
                                    isGrayscale = gray;
                                }
                                if (isGrayscale) {
                                    const grayBytes = new Uint8Array(intWidth * intHeight);
                                    for (let i = 0, g = 0; i < fallbackImgData.data.length; i += 4, g++) {
                                        grayBytes[g] = fallbackImgData.data[i];
                                    }
                                    const flateRes = grayBytes;
                                    (flateRes as any).isFlate = true;
                                    (flateRes as any).is1BitFlate = false;
                                    (flateRes as any).colorSpace = 'DeviceGray';
                                    (flateRes as any).bitsPerComponent = 8;
                                    (flateRes as any).isCompressed = false;
                                    (flateRes as any).width = intWidth;
                                    (flateRes as any).height = intHeight;
                                    resolve(flateRes);
                                    return;
                                } else {
                                    const rgbBytes = new Uint8Array(intWidth * intHeight * 3);
                                    for (let i = 0, rgb = 0; i < fallbackImgData.data.length; i += 4, rgb += 3) {
                                        rgbBytes[rgb] = fallbackImgData.data[i];
                                        rgbBytes[rgb + 1] = fallbackImgData.data[i + 1];
                                        rgbBytes[rgb + 2] = fallbackImgData.data[i + 2];
                                    }
                                    const flateRes = rgbBytes;
                                    (flateRes as any).isFlate = true;
                                    (flateRes as any).is1BitFlate = false;
                                    (flateRes as any).colorSpace = 'DeviceRGB';
                                    (flateRes as any).bitsPerComponent = 8;
                                    (flateRes as any).isCompressed = false;
                                    (flateRes as any).width = intWidth;
                                    (flateRes as any).height = intHeight;
                                    resolve(flateRes);
                                    return;
                                }
                            }
                        } catch (flateFallbackErr) {
                            throw new Error(`Failed to encode Flate image for image page: ${flateFallbackErr}`);
                        }
                    }

                    if (workerResult && workerResult.jpegBytes) {
                        resolve(workerResult.jpegBytes);
                        return;
                    }

                    if (workerResult && workerResult.imageData) {
                        ctx.putImageData(workerResult.imageData, 0, 0);
                    }

                    if (canvas.toBlob) {
                        canvas.toBlob(async (blob) => {
                            if (blob) {
                                const buf = await blob.arrayBuffer();
                                resolve(new Uint8Array(buf));
                            } else {
                                resolve(null);
                            }
                        }, 'image/jpeg', quality);
                    } else {
                        const dataUrl = canvas.toDataURL('image/jpeg', quality);
                        const binary = atob(dataUrl.split(',')[1]);
                        const bytes = new Uint8Array(binary.length);
                        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                        resolve(bytes);
                    }
                } finally {
                    releaseCanvas(canvas);
                }
            };
            img.onerror = () => resolve(null);
            img.src = resolvedDataUrl;
        });
    }

    /**
     * Converts a Uint8Array binary buffer to a data URL without stack overflow.
     */
    public uint8ArrayToDataUrl(bytes: Uint8Array, mimeType: string = 'image/jpeg'): string {
        let binary = '';
        const len = bytes.byteLength;
        const chunkSize = 8192;
        for (let i = 0; i < len; i += chunkSize) {
            const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
            binary += String.fromCharCode.apply(null, chunk as any);
        }
        return `data:${mimeType};base64,${btoa(binary)}`;
    }

    /**
     * Register a temporary file created during current scanning/editing session
     */
    registerTempFile(filePath: string): void {
        this.tempSessionFiles.add(filePath);
    }

    /**
     * Clean up all temporary files created during the current session
     */
    async cleanupTempFiles(): Promise<void> {
        for (const file of this.tempSessionFiles) {
            try {
                await this.fs.deleteFile({ path: file, directory: Directory.Cache });
            } catch (e) { }
        }
        this.tempSessionFiles.clear();
        this.pageImageCache.clear();
        await this.closePdfSession();
    }

    /**
     * Cleans up any orphaned temp_page_* files in Directory.Cache from previous sessions
     */
    async cleanupOrphanedTempFiles(): Promise<void> {
        try {
            const result = await this.fs.readdir({
                path: '.',
                directory: Directory.Cache
            });
            if (result && result.files) {
                for (const file of result.files) {
                    const name = typeof file === 'string' ? file : file.name;
                    if (name && (name.startsWith('temp_page_') || name.startsWith('thumb_temp_'))) {
                        try {
                            await this.fs.deleteFile({ path: name, directory: Directory.Cache });
                        } catch (e) { }
                    }
                }
            }
        } catch (e) { }
    }

    // File Validation Methods
    /**
     * Validate file size before processing
     * @returns { valid: boolean, error?: string }
     */
    validateFileSize(fileSizeInBytes: number): { valid: boolean; error?: string } {
        if (fileSizeInBytes > this.MAX_FILE_SIZE) {
            const maxSizeMB = this.MAX_FILE_SIZE / (1024 * 1024);
            return {
                valid: false,
                error: `File too large. Maximum size: ${maxSizeMB}MB`
            };
        }
        return { valid: true };
    }

    /**
     * Validate PDF page count
     * @returns { valid: boolean, warning?: string }
     */
    validatePdfPages(pageCount: number): { valid: boolean; warning?: string } {
        if (pageCount > this.MAX_PDF_PAGES) {
            return {
                valid: true,
                warning: `Large PDF detected (${pageCount} pages). This may take longer to process. Processing will continue in background.`
            };
        }
        return { valid: true };
    }

    // Processing State Management
    /**
     * Save processing state to persistent storage
     */
    async saveProcessingState(state: ProcessingState): Promise<void> {
        try {
            this._processingState = state;
            await this.fs.writeFile({
                path: 'processing_state.json',
                data: JSON.stringify(state),
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
        } catch (e) {
            console.error('Failed to save processing state:', e);
        }
    }

    /**
     * Load processing state from storage
     */
    private async loadProcessingState(): Promise<void> {
        try {
            const file = await this.fs.readFile({
                path: 'processing_state.json',
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
            this._processingState = JSON.parse(file.data as string);
            console.log('Processing state loaded:', this._processingState?.fileName);
        } catch (e) {
            // No saved state - this is normal on first run
            this._processingState = null;
        }
    }

    /**
     * Get current processing state
     */
    async getProcessingState(): Promise<ProcessingState | null> {
        return this._processingState;
    }

    /**
     * Clear processing state (call when processing completes)
     */
    async clearProcessingState(): Promise<void> {
        try {
            this._processingState = null;
            await this.fs.deleteFile({
                path: 'processing_state.json',
                directory: Directory.Data
            });
            console.log('Processing state cleared');
        } catch (e) {
            // File might not exist - that's okay
        }
    }

    /**
     * Update processing progress
     */
    async updateProcessingProgress(progress: number, processedPages?: number): Promise<void> {
        if (this._processingState) {
            this._processingState.progress = progress;
            if (processedPages !== undefined) {
                this._processingState.processedPages = processedPages;
            }
            this._processingState.timestamp = Date.now();
            await this.saveProcessingState(this._processingState);
        }
    }

    // Document State Methods
    get documents(): ScannedDocument[] {
        return this._documents;
    }

    /**
     * Parses catalog raw string supporting both legacy array format and versioned container.
     */
    private parseCatalogData(raw: string): ScannedDocument[] | null {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                return parsed;
            } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.documents)) {
                return parsed.documents;
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * Resumes any migration that was interrupted by app termination (Req 7).
     */
    private async checkAndResumeInterruptedMigration(): Promise<void> {
        try {
            const stateFile = await this.fs.readFile({
                path: 'migration_state.json',
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
            if (stateFile && stateFile.data) {
                const state: MigrationState = JSON.parse(stateFile.data as string);
                if (state && state.inProgress) {
                    console.log('Detected interrupted migration from version', state.fromVersion, 'to', state.toVersion);
                    if (state.migratedThumbnails) {
                        for (const item of state.migratedThumbnails) {
                            try {
                                const stat = await this.fs.stat({ path: item.migrated, directory: Directory.Data });
                                if (!stat || stat.size === 0) {
                                    console.warn('Incomplete migrated thumbnail detected:', item.migrated);
                                }
                            } catch {}
                        }
                    }
                }
            }
        } catch {
            // No migration lock file present (normal state)
        }
    }

    /**
     * Executes safe, verified migrations using copy-verify-preserve (Req 7, 8).
     */
    private async executeSafeMigrations(): Promise<void> {
        const needingMigration = this._documents.filter(d => d.thumbnail && d.thumbnail.startsWith('data:'));
        if (needingMigration.length === 0) {
            try {
                await this.fs.deleteFile({ path: 'migration_state.json', directory: Directory.Data });
            } catch {}
            return;
        }

        const migrationState: MigrationState = {
            inProgress: true,
            fromVersion: 1,
            toVersion: 2,
            startedAt: Date.now(),
            migratedThumbnails: []
        };

        try {
            await this.fs.writeFile({
                path: 'migration_state.json',
                data: JSON.stringify(migrationState),
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });

            for (const doc of needingMigration) {
                if (doc.thumbnail && doc.thumbnail.startsWith('data:')) {
                    const originalThumb = doc.thumbnail;
                    const fileName = await this.saveThumbnailToFile(originalThumb);

                    // Verify file exists on disk with size > 0 (Req 8)
                    const stat = await this.fs.stat({ path: fileName, directory: Directory.Data });
                    if (!stat || stat.size === 0) {
                        throw new Error(`Migration verification failed for thumbnail ${fileName}`);
                    }

                    // Update reference only after verification passes
                    doc.thumbnail = fileName;
                    migrationState.migratedThumbnails?.push({
                        original: originalThumb.substring(0, 50) + '...',
                        migrated: fileName
                    });

                    // Update migration state checkpoint
                    await this.fs.writeFile({
                        path: 'migration_state.json',
                        data: JSON.stringify(migrationState),
                        directory: Directory.Data,
                        encoding: Encoding.UTF8
                    });
                }
            }

            // Commit atomic save of updated catalog
            await this.saveDocumentsList();

            // Only delete migration lock after catalog is safely verified and committed
            await this.fs.deleteFile({
                path: 'migration_state.json',
                directory: Directory.Data
            });
            console.log(`Successfully migrated ${needingMigration.length} document thumbnails to disk!`);
        } catch (migErr) {
            console.error('Migration halted or interrupted. Originals preserved:', migErr);
        }
    }

    /**
     * Memory-conscious PDF page count determination (Req 4).
     * Avoids loading/decoding entire multi-megabyte PDFs into string memory.
     * Uses PDF.js URL streaming or binary xref parsing via PDFDocument.load.
     */
    public async getPdfPageCount(fileName: string): Promise<number> {
        // 1. Try memory-conscious URL streaming via PDF.js (reads only trailer/page table)
        try {
            const uriResult = await this.fs.getUri({ path: fileName, directory: Directory.Data });
            if (uriResult && uriResult.uri) {
                const fileSrc = Capacitor.isNativePlatform() ? Capacitor.convertFileSrc(uriResult.uri) : uriResult.uri;
                const loadingTask = pdfjsLib.getDocument({
                    url: fileSrc,
                    disableAutoFetch: true,
                    disableStream: false
                });
                const pdf = await loadingTask.promise;
                const pages = pdf.numPages;
                await pdf.cleanup();
                await pdf.destroy();
                if (pages > 0) return pages;
            }
        } catch {}

        // 2. Binary xref parsing via PDFDocument.load (handles compressed /ObjStm streams)
        try {
            const fileContent = await this.fs.readFile({
                path: fileName,
                directory: Directory.Data
            });
            if (fileContent && fileContent.data) {
                const raw = fileContent.data as string;
                const base64 = raw.includes(',') ? raw.substring(raw.indexOf(',') + 1) : raw;
                const binary = atob(base64);
                const len = binary.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    bytes[i] = binary.charCodeAt(i);
                }
                const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
                const count = pdfDoc.getPageCount();
                if (count > 0) return count;
            }
        } catch {
            // 3. Fallback for mock/test strings or non-standard PDFs
            try {
                const fileContent = await this.fs.readFile({
                    path: fileName,
                    directory: Directory.Data
                });
                if (fileContent && fileContent.data) {
                    const raw = fileContent.data as string;
                    const base64 = raw.includes(',') ? raw.substring(raw.indexOf(',') + 1) : raw;
                    const binary = atob(base64);
                    const matches = binary.match(/\/Type\s*\/Page[^s]/g);
                    if (matches && matches.length > 0) {
                        return matches.length;
                    }
                }
            } catch {}
        }

        return 1;
    }

    /**
     * Computes a fast, lightweight signature for a file to detect duplicates without reading whole contents.
     */
    public async computeFileSignature(fileName: string): Promise<string | null> {
        try {
            const stat = await this.fs.stat({ path: fileName, directory: Directory.Data });
            if (!stat || typeof stat.size !== 'number') return null;
            const ext = (fileName.split('.').pop() || '').toLowerCase();
            return `${ext}_${stat.size}`;
        } catch {
            return null;
        }
    }

    /**
     * Conservative Orphan Recovery (Req 4, 5).
     * Discovers unreferenced doc_* files in Directory.Data, preserves multi-page relationships,
     * avoids duplicate recovery, and NEVER automatically deletes any unknown files.
     */
    public async recoverOrphanDocuments(): Promise<ScannedDocument[]> {
        const recovered: ScannedDocument[] = [];
        try {
            const dir = await this.fs.readdir({
                path: '.',
                directory: Directory.Data
            });
            if (!dir || !dir.files) return recovered;

            const knownFiles = new Set<string>();
            const knownSignatures = new Set<string>();

            for (const doc of this._documents) {
                if (doc.fullImage) {
                    knownFiles.add(doc.fullImage);
                    const sig = await this.computeFileSignature(doc.fullImage);
                    if (sig) knownSignatures.add(sig);
                }
                if (doc.thumbnail) knownFiles.add(doc.thumbnail);
            }

            for (const fileItem of dir.files) {
                const fileName = typeof fileItem === 'string' ? fileItem : fileItem.name;
                if (!fileName) continue;

                // Only inspect unreferenced document files starting with doc_
                if (fileName.startsWith('doc_') && !knownFiles.has(fileName)) {
                    const ext = fileName.split('.').pop()?.toLowerCase();
                    if (ext !== 'pdf' && ext !== 'jpg' && ext !== 'jpeg' && ext !== 'png') {
                        // Conservative rule: do not touch or delete unknown files (Req 4)
                        continue;
                    }

                    // Check for duplicate orphan file without deleting original file
                    const fileSig = await this.computeFileSignature(fileName);
                    if (fileSig && knownSignatures.has(fileSig)) {
                        console.log('Skipping duplicate orphan document file without deleting:', fileName);
                        continue;
                    }
                    if (fileSig) {
                        knownSignatures.add(fileSig);
                    }

                    // Extract timestamp if encoded in doc_<timestamp>_<random>.<ext>
                    const parts = fileName.split('_');
                    const ts = parts.length >= 2 ? parseInt(parts[1], 10) : 0;
                    const dateStr = !isNaN(ts) && ts > 0 ? new Date(ts).toLocaleString() : new Date().toLocaleString();
                    const isPdf = ext === 'pdf';

                    let pageCount = 1;
                    if (isPdf) {
                        pageCount = await this.getPdfPageCount(fileName);
                    }

                    const docEntry: ScannedDocument = {
                        name: `Recovered_${fileName.replace(/\.[^/.]+$/, "")}`,
                        date: dateStr,
                        thumbnail: null,
                        fullImage: fileName,
                        type: isPdf ? 'pdf' : 'image',
                        pageCount
                    };

                    // Generate thumbnail for the recovered document
                    try {
                        let thumbData: string | null = null;
                        if (isPdf) {
                            const directMock = await this.createThumbnail(fileName, 170, 0.65).catch(() => null);
                            if (directMock && directMock.startsWith('data:image/')) {
                                thumbData = directMock;
                            } else {
                                const uriResult = await this.fs.getUri({ path: fileName, directory: Directory.Data }).catch(() => null);
                                let pdf: pdfjsLib.PDFDocumentProxy | null = null;
                                if (uriResult?.uri) {
                                    const src = Capacitor.isNativePlatform() ? Capacitor.convertFileSrc(uriResult.uri) : uriResult.uri;
                                    pdf = await pdfjsLib.getDocument({ url: src, disableAutoFetch: true }).promise.catch(() => null);
                                }
                                if (!pdf) {
                                    const fileContent = await this.fs.readFile({ path: fileName, directory: Directory.Data });
                                    const raw = (fileContent.data as string) || '';
                                    const base64 = raw.includes(',') ? raw.substring(raw.indexOf(',') + 1) : raw;
                                    const bin = atob(base64);
                                    const bytes = new Uint8Array(bin.length);
                                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                                    pdf = await pdfjsLib.getDocument({ data: bytes.buffer }).promise.catch(() => null);
                                }
                                if (pdf) {
                                    const page = await pdf.getPage(1);
                                    const viewport = page.getViewport({ scale: 1 });
                                    const scale = 170 / (viewport.width || 1);
                                    const scaledViewport = page.getViewport({ scale });
                                    const canvas = document.createElement('canvas');
                                    canvas.width = Math.max(1, Math.round(scaledViewport.width));
                                    canvas.height = Math.max(1, Math.round(scaledViewport.height));
                                    const ctx = canvas.getContext('2d')!;
                                    await page.render({ canvasContext: ctx, viewport: scaledViewport, canvas }).promise;
                                    thumbData = canvas.toDataURL('image/jpeg', 0.65);
                                    releaseCanvas(canvas);
                                    await pdf.cleanup();
                                    await pdf.destroy();
                                }
                            }
                        } else {
                            thumbData = await this.createThumbnail(fileName, 170, 0.65);
                        }

                        if (thumbData) {
                            const thumbFileName = `thumb_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
                            await this.fs.writeFile({
                                path: thumbFileName,
                                data: thumbData,
                                directory: Directory.Data
                            });
                            docEntry.thumbnail = thumbFileName;
                            docEntry.displayThumbnail = thumbData;
                        }
                    } catch (thumbErr) {
                        console.warn('Could not generate thumbnail for recovered document:', fileName, thumbErr);
                    }

                    recovered.push(docEntry);
                }
            }
        } catch (e) {
            console.warn('Error during orphan recovery scan:', e);
        }
        return recovered;
    }

    /**
     * Resilient Document Loading with 4-Tier Fallback (Req 1, 3).
     * Distinguishes clean install, missing metadata, corrupted metadata, and transient errors.
     * Checks primary documents.json -> staging documents.json.tmp -> backup documents.json.bak -> orphan recovery.
     * NEVER resets to empty array on transient error or unparseable metadata.
     */
    async loadDocuments(): Promise<void> {
        await this.checkAndResumeInterruptedMigration();

        let loadedDocs: ScannedDocument[] | null = null;
        let recoverySource: 'none' | 'tmp' | 'bak' | 'orphans' = 'none';

        // Step 1: Attempt to read primary documents.json
        try {
            const readFile = await this.fs.readFile({
                path: 'documents.json',
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });

            if (readFile && readFile.data) {
                loadedDocs = this.parseCatalogData(readFile.data as string);
                if (loadedDocs !== null) {
                    this._catalogLoadStatus = 'loaded_ok';
                    // Clean up any lingering temporary file if present
                    try {
                        await this.fs.deleteFile({ path: 'documents.json.tmp', directory: Directory.Data });
                    } catch {}
                } else {
                    throw new SyntaxError('Invalid JSON structure in documents.json');
                }
            }
        } catch (primaryErr: any) {
            const msg = (primaryErr?.message || '').toLowerCase();
            const isFileNotFound = msg.includes('does not exist') || msg.includes('no such file') || msg.includes('not found') || msg.includes('enoent');
            const isCorrupt = primaryErr instanceof SyntaxError || msg.includes('syntax') || msg.includes('unexpected token') || msg.includes('json');

            if (isCorrupt) {
                console.warn('Primary documents.json corrupted:', primaryErr);
                // Preserve corrupted file for forensic recovery (Req 8)
                try {
                    const rawBad = await this.fs.readFile({
                        path: 'documents.json',
                        directory: Directory.Data,
                        encoding: Encoding.UTF8
                    });
                    await this.fs.writeFile({
                        path: `documents_corrupted_${Date.now()}.json`,
                        data: rawBad.data,
                        directory: Directory.Data,
                        encoding: Encoding.UTF8
                    });
                } catch {}
            } else if (!isFileNotFound) {
                // Transient I/O or permissions error (Req 3)
                console.error('Transient filesystem error reading documents.json:', primaryErr);
                this._catalogLoadStatus = 'transient_error';
                // If we already have documents in memory, DO NOT reset to empty array! (Req 1)
                if (this._isCatalogLoaded && this._documents.length > 0) {
                    return;
                }
            }
        }

        // Step 2: If primary failed or was corrupt, attempt to recover from documents.json.tmp
        if (!loadedDocs) {
            try {
                const tmpFile = await this.fs.readFile({
                    path: 'documents.json.tmp',
                    directory: Directory.Data,
                    encoding: Encoding.UTF8
                });
                if (tmpFile && tmpFile.data) {
                    const tmpDocs = this.parseCatalogData(tmpFile.data as string);
                    if (tmpDocs !== null) {
                        loadedDocs = tmpDocs;
                        recoverySource = 'tmp';
                        this._catalogLoadStatus = 'recovered_from_tmp';
                        console.log('Successfully recovered document catalog from documents.json.tmp!');
                    }
                }
            } catch {
                // Temp file not present or unreadable
            }
        }

        // Step 3: If still not loaded, attempt to recover from documents.json.bak
        if (!loadedDocs) {
            try {
                const bakFile = await this.fs.readFile({
                    path: 'documents.json.bak',
                    directory: Directory.Data,
                    encoding: Encoding.UTF8
                });
                if (bakFile && bakFile.data) {
                    const bakDocs = this.parseCatalogData(bakFile.data as string);
                    if (bakDocs !== null) {
                        loadedDocs = bakDocs;
                        recoverySource = 'bak';
                        this._catalogLoadStatus = 'recovered_from_bak';
                        console.log('Successfully recovered document catalog from backup!');
                    }
                }
            } catch {
                // Backup not present or unreadable
            }
        }

        // Step 4: If still not loaded, distinguish clean install vs lost metadata with orphan recovery (Req 3, 4)
        if (!loadedDocs) {
            const orphanDocs = await this.recoverOrphanDocuments();
            if (orphanDocs.length > 0) {
                loadedDocs = orphanDocs;
                recoverySource = 'orphans';
                this._catalogLoadStatus = 'recovered_orphans';
                console.log(`Recovered ${orphanDocs.length} orphan documents from disk.`);
            } else {
                // Truly clean install: no primary, no tmp, no backup, no doc_* files on disk
                loadedDocs = [];
                this._catalogLoadStatus = 'clean_install';
            }
        }

        // Safe catalog assignment (NEVER reset to [] after read or parsing failure)
        this._documents = loadedDocs;
        this._isCatalogLoaded = true;

        // If recovered from tmp, backup, or orphans, commit save to recreate primary documents.json
        if (recoverySource !== 'none') {
            try {
                await this.saveDocumentsList();
            } catch (saveErr) {
                console.error('Failed to commit recovered catalog:', saveErr);
            }
        }

        // Step 5: Execute restartable migrations (Req 7, 8)
        await this.executeSafeMigrations();
    }

    async addDocument(doc: ScannedDocument) {
        let createdImageFile: string | null = null;
        let createdThumbFile: string | null = null;

        try {
            // If fullImage is Base64, save to filesystem
            if (doc.fullImage && doc.fullImage.startsWith('data:')) {
                const timestamp = new Date().getTime();
                const ext = doc.type === 'pdf' ? 'pdf' : 'jpg';
                const fileName = `doc_${timestamp}_${Math.floor(Math.random() * 1000)}.${ext}`;

                await this.fs.writeFile({
                    path: fileName,
                    data: doc.fullImage,
                    directory: Directory.Data
                });
                createdImageFile = fileName;
                doc.fullImage = fileName;
            }

            // If thumbnail is Base64, save to filesystem
            if (doc.thumbnail && doc.thumbnail.startsWith('data:')) {
                const thumbFile = await this.saveThumbnailToFile(doc.thumbnail);
                createdThumbFile = thumbFile;
                doc.thumbnail = thumbFile;
            }

            // Pre-load displayThumbnail so it appears immediately in the UI
            doc.displayThumbnail = await this.resolveThumbnailUrl(doc);

            this._documents.unshift(doc);
            await this.saveDocumentsList();
        } catch (e: any) {
            // Roll back if catalog save failed
            const idx = this._documents.indexOf(doc);
            if (idx > -1) {
                this._documents.splice(idx, 1);
            }
            if (createdImageFile) {
                try {
                    await this.fs.deleteFile({ path: createdImageFile, directory: Directory.Data });
                } catch {}
            }
            if (createdThumbFile) {
                try {
                    await this.fs.deleteFile({ path: createdThumbFile, directory: Directory.Data });
                } catch {}
            }
            console.error('Failed to add document:', e);
            const msg = (e?.message || '').toLowerCase();
            if (msg.includes('quota') || msg.includes('storage') || msg.includes('space') || msg.includes('enospc')) {
                throw new Error('Device storage is full. Please free up space and try again.');
            }
            throw e;
        }
    }

    async updateDocument(originalDoc: ScannedDocument, newImageBase64: string, newThumbnail: string, newType?: 'image' | 'pdf') {
        const oldFile = originalDoc.fullImage;
        const oldThumb = originalDoc.thumbnail;
        const timestamp = new Date().getTime();
        if (newType) {
            originalDoc.type = newType;
            if (newType === 'pdf' && originalDoc.name.endsWith('.jpg')) {
                originalDoc.name = originalDoc.name.replace(/\.jpg$/i, '.pdf');
            }
        }
        const ext = originalDoc.type === 'pdf' ? 'pdf' : 'jpg';
        const fileName = `doc_${timestamp}_${Math.floor(Math.random() * 1000)}.${ext}`;

        let finalFile = fileName;

        try {
            // 1. Save new high-res file if base64 data URL
            if (newImageBase64.startsWith('data:')) {
                await this.fs.writeFile({
                    path: fileName,
                    data: newImageBase64,
                    directory: Directory.Data
                });
            } else {
                finalFile = newImageBase64;
            }

            // 2. Save new thumbnail file
            const thumbFileName = await this.saveThumbnailToFile(newThumbnail);

            // 3. VERIFY new files exist before touching metadata or old files (Req 8)
            const imgStat = await this.fs.stat({ path: finalFile, directory: Directory.Data });
            const thumbStat = await this.fs.stat({ path: thumbFileName, directory: Directory.Data });
            if (!imgStat || imgStat.size === 0 || !thumbStat || thumbStat.size === 0) {
                throw new Error('Verification failed: newly written document files are missing or empty.');
            }

            // 4. Update references in document object
            originalDoc.fullImage = finalFile;
            originalDoc.thumbnail = thumbFileName;
            originalDoc.fileSize = imgStat.size;
            if (this._activeDocument?.images?.length) {
                originalDoc.pageCount = this._activeDocument.images.length;
            }

            // Invalidate cache for replaced files
            if (oldFile) {
                this.pageImageCache.delete(oldFile);
            }
            if (oldThumb) {
                this.pageImageCache.delete(oldThumb);
            }

            // Update displayThumbnail so the new thumbnail appears immediately
            originalDoc.displayThumbnail = await this.resolveThumbnailUrl(originalDoc);

            // 5. Commit atomic save to catalog
            await this.saveDocumentsList();
            await this.cleanupTempFiles();

            // 6. ONLY AFTER successful verified save, delete old files (Req 8)
            if (oldFile && !oldFile.startsWith('data:') && oldFile !== finalFile) {
                try {
                    await this.fs.deleteFile({ path: oldFile, directory: Directory.Data });
                } catch (e) { }
            }
            if (oldThumb && !oldThumb.startsWith('data:') && oldThumb !== thumbFileName) {
                try {
                    await this.fs.deleteFile({ path: oldThumb, directory: Directory.Data });
                } catch (e) { }
            }

        } catch (e: any) {
            console.error('Failed to update document files', e);
            const msg = (e?.message || '').toLowerCase();
            if (msg.includes('quota') || msg.includes('storage') || msg.includes('space') || msg.includes('enospc')) {
                throw new Error('Device storage is full. Please free up space and try again.');
            }
            throw e;
        }
    }

    async deleteDocument(doc: ScannedDocument) {
        if (doc.fullImage) {
            this.pageImageCache.delete(doc.fullImage);
        }
        if (doc.thumbnail) {
            this.pageImageCache.delete(doc.thumbnail);
        }

        const index = this._documents.findIndex(d => d.name === doc.name && d.date === doc.date);
        if (index > -1) {
            const [removed] = this._documents.splice(index, 1);
            try {
                await this.saveDocumentsList();
            } catch (saveErr) {
                // If saving catalog failed, roll back removal!
                this._documents.splice(index, 0, removed);
                throw saveErr;
            }
        }

        // Only after metadata is successfully saved, delete physical files
        if (doc.fullImage && !doc.fullImage.startsWith('data:')) {
            try {
                await this.fs.deleteFile({ path: doc.fullImage, directory: Directory.Data });
            } catch (e) { }
        }
        if (doc.thumbnail && !doc.thumbnail.startsWith('data:')) {
            try {
                await this.fs.deleteFile({ path: doc.thumbnail, directory: Directory.Data });
            } catch (e) { }
        }
    }

    async renameDocument(doc: ScannedDocument, newName: string) {
        // ONLY update the display name. DO NOT RENAME THE FILE.
        // This makes renaming instant and prevents file lock issues.
        doc.name = newName;
        await this.saveDocumentsList();
    }

    /**
     * Resolves and returns the file size in bytes for a document.
     * Caches the size on doc.fileSize for subsequent lookups.
     */
    public async getDocumentSize(doc: ScannedDocument): Promise<number | undefined> {
        if (typeof doc.fileSize === 'number' && doc.fileSize > 0) {
            return doc.fileSize;
        }
        if (!doc.fullImage) return undefined;

        if (doc.fullImage.startsWith('data:')) {
            const commaIdx = doc.fullImage.indexOf(',');
            const base64Len = commaIdx > -1 ? doc.fullImage.length - commaIdx - 1 : doc.fullImage.length;
            const size = Math.round(base64Len * 0.75);
            doc.fileSize = size;
            return size;
        }

        try {
            const stat = await this.fs.stat({
                path: doc.fullImage,
                directory: Directory.Data
            });
            if (stat && typeof stat.size === 'number') {
                doc.fileSize = stat.size;
                return stat.size;
            }
        } catch { }
        return undefined;
    }

    /**
     * Shared storage export using Storage Access Framework (SAF) / MediaStore / Download Manager (Req 6).
     * Does NOT rely on share sheet as a guaranteed destination.
     */
    async saveDocumentAs(
        doc: ScannedDocument,
        format: 'image' | 'pdf'
    ): Promise<{ success: boolean; message: string; path?: string }> {
        if (!doc.fullImage) {
            throw new Error('Document has no image data to export');
        }

        const baseName = doc.name.replace(/\.[^/.]+$/, "");
        const uniqueSuffix = `_${Date.now()}`;
        const isPdf = format === 'pdf' || doc.type === 'pdf' || (doc.name.toLowerCase().endsWith('.pdf'));
        const fileName = isPdf ?
            `${baseName}${uniqueSuffix}.pdf` :
            `${baseName}_saved${uniqueSuffix}.jpg`;

        const mimeType = isPdf ? 'application/pdf' : 'image/jpeg';
        const ext = isPdf ? 'pdf' : 'jpg';

        let blob: Blob | null = null;
        if (isPdf) {
            if (doc.type === 'pdf' || doc.name.toLowerCase().endsWith('.pdf')) {
                // If it's already a PDF, read its binary blob directly from storage (zero Base64 / atob overhead)
                blob = await this.loadDocumentBlob(doc.fullImage);
            } else {
                // Multi-page or image document exported to PDF: preserve all pages and filters
                const pages = (doc.pageRefs && doc.pageRefs.length > 0) ? doc.pageRefs : [doc.fullImage];
                blob = await this.exportAsPDF(pages, baseName, { pageFilters: doc.pageFilters, filterOptions: doc.filterOptions });
            }
        } else {
            blob = await this.loadDocumentBlob(doc.fullImage);
        }

        if (!blob) {
            throw new Error('Failed to load document content for export');
        }

        // 1. Android Native Export: Storage Access Framework (SAF) & MediaStore
        if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
            const dataToWrite = await this.blobToBase64DataOnly(blob);
            try {
                // Tier 1 on Android: Storage Access Framework (ACTION_CREATE_DOCUMENT)
                const safResult = await this.nativeStorage.exportWithSAF({
                    fileName,
                    base64Data: dataToWrite,
                    mimeType
                });

                if (safResult && safResult.cancelled) {
                    return { success: false, message: 'Export cancelled by user' };
                }

                if (safResult && safResult.success) {
                    const msg = `File saved successfully via Document Picker as ${fileName}`;
                    return {
                        success: true,
                        path: safResult.uri || fileName,
                        message: msg
                    };
                }
            } catch (safErr) {
                console.warn('Native SAF export failed, attempting MediaStore fallback:', safErr);
            }

            // Tier 2 on Android: MediaStore (Android 10+ / API 29+ zero permissions) or public folder fallback
            try {
                const mediaResult = await this.nativeStorage.exportToMediaStore({
                    fileName,
                    base64Data: dataToWrite,
                    mimeType,
                    directory: 'DOCUMENTS'
                });

                if (mediaResult && mediaResult.success) {
                    const msg = `File saved to Documents folder as ${fileName}`;
                    return {
                        success: true,
                        path: mediaResult.path || mediaResult.uri || `Documents/${fileName}`,
                        message: msg
                    };
                }
            } catch (mediaErr: any) {
                console.error('Native MediaStore export failed:', mediaErr);
                throw new Error(`Android export failed: ${mediaErr?.message || mediaErr}`);
            }
        }

        // 2. Web / Desktop File System Access API (when permitted and supported)
        if (typeof window !== 'undefined' && 'showSaveFilePicker' in window) {
            try {
                const handle = await (window as any).showSaveFilePicker({
                    suggestedName: fileName,
                    types: [{
                        description: isPdf ? 'PDF Document' : 'JPEG Image',
                        accept: { [mimeType]: [`.${ext}`] }
                    }]
                });
                const writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
                const msg = `File saved successfully as ${fileName}`;
                return { success: true, message: msg };
            } catch (safErr: any) {
                if (safErr?.name === 'AbortError') {
                    return { success: false, message: 'Export cancelled by user' };
                }
                console.warn('showSaveFilePicker unavailable or gesture expired, using direct download:', safErr);
            }
        }

        // 3. Web / Standard Browser Download Manager
        this.downloadBlob(blob, fileName);
        const webMsg = `File downloaded as ${fileName}`;
        return {
            success: true,
            path: `Downloads/${fileName}`,
            message: webMsg
        };
    }

    /**
     * Determines the exact page count of a document safely and efficiently.
     */
    public async getDocumentPageCount(doc: ScannedDocument): Promise<number> {
        if (doc.pageCount && doc.pageCount > 0) {
            return doc.pageCount;
        }
        if (doc.pageRefs && doc.pageRefs.length > 0) {
            return doc.pageRefs.length;
        }
        const isPdf = doc.type === 'pdf' ||
            doc.name.toLowerCase().endsWith('.pdf') ||
            (!!doc.fullImage && (doc.fullImage.startsWith('data:application/pdf') || doc.fullImage.endsWith('.pdf')));
        if (!isPdf) {
            return 1;
        }
        if (doc.fullImage) {
            if (!doc.fullImage.startsWith('data:')) {
                try {
                    const count = await this.getPdfPageCount(doc.fullImage);
                    if (count > 0) return count;
                } catch {}
            }
            try {
                let pdfData = doc.fullImage;
                if (!pdfData.startsWith('data:')) {
                    const loaded = await this.loadDocumentImage(doc.fullImage);
                    if (loaded) pdfData = loaded;
                }
                const cleanBase64 = pdfData.split(',')[1] || pdfData;
                const binary = atob(cleanBase64);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const pdf = await pdfjsLib.getDocument({ data: bytes.buffer }).promise;
                const count = pdf.numPages;
                await pdf.cleanup();
                await pdf.destroy();
                return count;
            } catch {}
        }
        return 1;
    }

    /**
     * Exports a document's pages incrementally as separate image files.
     * Prevents loading all images into memory simultaneously, handles large documents safely,
     * supports cancellation via AbortSignal, and provides progress updates.
     */
    public async exportDocumentAsImages(
        doc: ScannedDocument,
        options?: ImageExportOptions
    ): Promise<ExportedImageResult[]> {
        if (!doc.fullImage) {
            throw new Error('Document has no image data to export');
        }

        const totalPages = await this.getDocumentPageCount(doc);
        const pagesToExport = (options?.pages && options.pages.length > 0)
            ? options.pages.filter(p => p >= 1 && p <= totalPages)
            : Array.from({ length: totalPages }, (_, i) => i + 1);

        if (pagesToExport.length === 0) {
            throw new Error('No valid pages to export');
        }

        const baseName = doc.name.replace(/\.[^/.]+$/, "");
        const isPdf = doc.type === 'pdf' ||
            doc.name.toLowerCase().endsWith('.pdf') ||
            (doc.fullImage.startsWith('data:application/pdf') || doc.fullImage.endsWith('.pdf'));
        const quality = options?.quality ?? 0.85;
        const exportedResults: ExportedImageResult[] = [];

        if (isPdf) {
            let pdfData = doc.fullImage;
            if (!pdfData.startsWith('data:')) {
                const loaded = await this.loadDocumentImage(doc.fullImage);
                if (loaded) pdfData = loaded;
                else throw new Error('Failed to load PDF file content');
            }

            await this.openPdfSession(pdfData, options?.password);

            try {
                for (let i = 0; i < pagesToExport.length; i++) {
                    if (options?.abortSignal?.aborted) {
                        throw new DOMException('Image export was aborted', 'AbortError');
                    }

                    const pageNum = pagesToExport[i];
                    options?.onProgress?.({
                        current: i + 1,
                        total: pagesToExport.length,
                        percentage: Math.round(((i + 1) / pagesToExport.length) * 100)
                    });

                    const filter: FilterType = doc.pageFilters?.[pageNum - 1] || 'original';
                    const bytes = await this.renderAndFilterPdfPage(pageNum, filter, options?.scale, quality);
                    if (!bytes) {
                        throw new Error(`Failed to render PDF page ${pageNum}`);
                    }

                    const fileName = (pagesToExport.length === 1 && totalPages === 1)
                        ? `${baseName}.jpg`
                        : `${baseName}_page_${pageNum}.jpg`;

                    const dataUrl = this.uint8ArrayToDataUrl(bytes, 'image/jpeg');
                    const cleanBase64 = dataUrl.split(',')[1];

                    // Write to cache so native share URIs are generated
                    await this.fs.writeFile({
                        path: fileName,
                        data: cleanBase64,
                        directory: Directory.Cache
                    });

                    let uri = '';
                    try {
                        const uriResult = await this.fs.getUri({
                            path: fileName,
                            directory: Directory.Cache
                        });
                        uri = uriResult?.uri || '';
                    } catch {}

                    const blob = new Blob([bytes as any], { type: 'image/jpeg' });
                    exportedResults.push({
                        fileName,
                        pageNum,
                        path: fileName,
                        uri: uri || URL.createObjectURL(blob),
                        base64Data: cleanBase64,
                        blob
                    });

                    // Yield to event loop to allow cancellation checks and GC
                    await new Promise(r => setTimeout(r, 0));
                }
            } finally {
                await this.closePdfSession();
            }
        } else {
            // Image document
            for (let i = 0; i < pagesToExport.length; i++) {
                if (options?.abortSignal?.aborted) {
                    throw new DOMException('Image export was aborted', 'AbortError');
                }

                const pageNum = pagesToExport[i];
                options?.onProgress?.({
                    current: i + 1,
                    total: pagesToExport.length,
                    percentage: Math.round(((i + 1) / pagesToExport.length) * 100)
                });

                const filter: FilterType = doc.pageFilters?.[pageNum - 1] || 'original';
                const imageRef = (doc.pageRefs && doc.pageRefs[pageNum - 1]) || doc.fullImage;
                const bytes = await this.renderAndFilterImagePage(imageRef, filter, quality);
                if (!bytes) {
                    throw new Error(`Failed to process image page ${pageNum}`);
                }

                const fileName = (pagesToExport.length === 1 && totalPages === 1)
                    ? `${baseName}.jpg`
                    : `${baseName}_page_${pageNum}.jpg`;

                const dataUrl = this.uint8ArrayToDataUrl(bytes, 'image/jpeg');
                const cleanBase64 = dataUrl.split(',')[1];

                await this.fs.writeFile({
                    path: fileName,
                    data: cleanBase64,
                    directory: Directory.Cache
                });

                let uri = '';
                try {
                    const uriResult = await this.fs.getUri({
                        path: fileName,
                        directory: Directory.Cache
                    });
                    uri = uriResult?.uri || '';
                } catch {}

                const blob = new Blob([bytes as any], { type: 'image/jpeg' });
                exportedResults.push({
                    fileName,
                    pageNum,
                    path: fileName,
                    uri: uri || URL.createObjectURL(blob),
                    base64Data: cleanBase64,
                    blob
                });

                await new Promise(r => setTimeout(r, 0));
            }
        }

        return exportedResults;
    }

    /**
     * Saves an individual exported image file to device storage (MediaStore on Android or Downloads on Web).
     */
    public async saveImageToDeviceStorage(
        fileName: string,
        base64Data: string,
        mimeType: string = 'image/jpeg'
    ): Promise<{ success: boolean; path?: string; message: string }> {
        const raw = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;

        if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
            try {
                const res = await this.nativeStorage.exportToMediaStore({
                    fileName,
                    base64Data: raw,
                    mimeType,
                    directory: 'DOCUMENTS'
                });
                if (res && res.success) {
                    return { success: true, path: res.path || res.uri, message: res.message || 'Saved to Documents' };
                }
            } catch (err: any) {
                console.warn('exportToMediaStore failed for', fileName, err);
            }
        }

        try {
            const binary = atob(raw);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const blob = new Blob([bytes], { type: mimeType });
            this.downloadBlob(blob, fileName);
            return { success: true, path: fileName, message: `Downloaded ${fileName}` };
        } catch (e: any) {
            return { success: false, message: e?.message || 'Failed to save file' };
        }
    }

    /**
     * Shares exported image files using native multi-file sharing or Web Share API.
     */
    public async shareExportedImages(
        results: ExportedImageResult[],
        docName?: string
    ): Promise<void> {
        if (!results || results.length === 0) return;

        const title = docName || 'Exported Images';

        if (Capacitor.isNativePlatform()) {
            const files = results.map(r => r.uri).filter(u => !!u);
            if (files.length > 0) {
                await Share.share({
                    title,
                    text: 'Shared via DocScan',
                    files,
                    dialogTitle: 'Share Images'
                });
                return;
            }
        }

        if (typeof navigator !== 'undefined' && (navigator as any).canShare) {
            try {
                const files: File[] = [];
                for (const r of results) {
                    if (r.blob) {
                        files.push(new File([r.blob], r.fileName, { type: 'image/jpeg' }));
                    }
                }
                if (files.length > 0 && (navigator as any).canShare({ files })) {
                    await (navigator as any).share({
                        title,
                        text: 'Shared via DocScan',
                        files
                    });
                    return;
                }
            } catch (e) {
                console.warn('Web share failed:', e);
            }
        }

        // Browser fallback: download each image
        for (const r of results) {
            if (r.blob) {
                this.downloadBlob(r.blob, r.fileName);
            }
        }
    }

    /**
     * Saves a binary Blob or Uint8Array directly to disk without creating enormous Base64 strings.
     * On Web, writes Blob directly to Capacitor Filesystem.
     * On Native, writes in memory-bounded chunks to avoid bridge memory pressure.
     */
    public async saveBinaryFile(
        path: string,
        data: Blob | Uint8Array,
        directory: Directory = Directory.Data
    ): Promise<string> {
        const tWriteStart = performance.now();
        const blob = data instanceof Blob ? data : new Blob([data as any]);

        if (!Capacitor.isNativePlatform()) {
            await this.fs.writeFile({
                path,
                data: blob,
                directory
            });
            if (this.currentSaveMetrics) {
                this.currentSaveMetrics.binaryFileWriteMs += performance.now() - tWriteStart;
            }
            return path;
        }

        // Native chunked stream
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const chunkSize = 512 * 1024;
        const totalChunks = Math.ceil(bytes.length / chunkSize);

        for (let i = 0; i < totalChunks; i++) {
            const start = i * chunkSize;
            const end = Math.min(start + chunkSize, bytes.length);
            const slice = bytes.subarray(start, end);
            const chunkBase64 = this.uint8ArrayToDataUrl(slice).split(',')[1];

            if (i === 0) {
                await this.fs.writeFile({
                    path,
                    data: chunkBase64,
                    directory
                });
            } else {
                await Filesystem.appendFile({
                    path,
                    data: chunkBase64,
                    directory
                });
            }
        }
        if (this.currentSaveMetrics) {
            this.currentSaveMetrics.binaryFileWriteMs += performance.now() - tWriteStart;
        }
        return path;
    }

    async saveProcessedDocument(
        images: string[],
        baseName: string,
        format: 'image' | 'pdf',
        thumbnail?: string,
        options?: PDFExportOptions
    ) {
        if (!images.length) return;

        // Ensure we have a valid name
        let name = baseName;
        // Strip extension if present
        name = name.replace(/\.(jpg|jpeg|png|pdf)$/i, '');

        const activeDoc = this.getActiveDocument();
        const exportOptions: PDFExportOptions = {
            ...options,
            onProgress: options?.onProgress || (this.activeExportProgress ? (p) => this.activeExportProgress!(p) : undefined),
            abortSignal: options?.abortSignal || this.activeExportAbortSignal || undefined,
            pageFilters: options?.pageFilters || (activeDoc?.pageFilters ? [...activeDoc.pageFilters] : undefined),
            filterOptions: options?.filterOptions || activeDoc?.filterOptions
        };

        try {
            if (format === 'pdf' || images.length > 1) {
                const pdfBlob = await this.exportAsPDF(images, name, exportOptions);
                const timestamp = new Date().getTime();
                const fileName = `doc_${timestamp}_${Math.floor(Math.random() * 1000)}.pdf`;

                // Save PDF directly to disk via binary file write (eliminates huge Base64 string!)
                await this.saveBinaryFile(fileName, pdfBlob, Directory.Data);

                await this.addDocument({
                    name: `${name}.pdf`,
                    date: new Date().toLocaleString(),
                    thumbnail: thumbnail || null,
                    fullImage: fileName,
                    type: 'pdf',
                    pageCount: images.length,
                    pageRefs: [...images],
                    fileSize: pdfBlob.size,
                    pageFilters: exportOptions.pageFilters,
                    filterOptions: exportOptions.filterOptions
                });
            } else {
                // Save as Image (First page only)
                const filter = exportOptions.pageFilters?.[0] || 'original';
                let firstImageData = await this.resolvePageDataUrl(images[0]);
                if (filter !== 'original') {
                    const filteredBytes = await this.renderAndFilterImagePage(images[0], filter, undefined, false, exportOptions.filterOptions);
                    if (filteredBytes) {
                        firstImageData = this.uint8ArrayToDataUrl(filteredBytes);
                    }
                }
                const imageSize = firstImageData.startsWith('data:')
                    ? Math.round((firstImageData.length - (firstImageData.indexOf(',') + 1)) * 0.75)
                    : undefined;

                await this.addDocument({
                    name: `${name}.jpg`,
                    date: new Date().toLocaleString(),
                    thumbnail: thumbnail || null,
                    fullImage: firstImageData,
                    type: 'image',
                    pageCount: 1,
                    fileSize: imageSize,
                    pageFilters: [filter],
                    filterOptions: exportOptions.filterOptions
                });
            }
            await this.cleanupTempFiles();
        } catch (e: any) {
            console.error('Failed to save processed document:', e);
            const msg = (e?.message || '').toLowerCase();
            if (msg.includes('quota') || msg.includes('storage') || msg.includes('space') || msg.includes('enospc')) {
                throw new Error('Device storage is full. Please free up space and try again.');
            }
            throw e;
        }
    }

    /**
     * Safe Catalog Updates (Req 1, Req 2).
     * Prevents data loss on Android where Capacitor Filesystem.rename is not atomic.
     * Always preserves verified backup (.bak) and temporary catalog (.tmp)
     * until the new catalog has been successfully written and verified on disk.
     */
    public async saveDocumentsList(): Promise<void> {
        const tDbStart = performance.now();
        if (!this._isCatalogLoaded) {
            throw new Error('Safety guard: cannot save document catalog because it has not been safely loaded.');
        }

        const payload: DocumentCatalogPayload = {
            version: 2,
            lastSaved: Date.now(),
            documents: this._documents
        };
        const jsonString = JSON.stringify(payload, null, 2);

        // 1. Write to temporary staging file
        const tempFile = 'documents.json.tmp';
        await this.fs.writeFile({
            path: tempFile,
            data: jsonString,
            directory: Directory.Data,
            encoding: Encoding.UTF8
        });

        // 2. Validate temp file: read back and verify JSON integrity and document count
        try {
            const verifyTemp = await this.fs.readFile({
                path: tempFile,
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
            const verifiedDocs = this.parseCatalogData(verifyTemp.data as string);
            if (!verifiedDocs || verifiedDocs.length !== this._documents.length) {
                throw new Error('Validation mismatch in temp catalog file');
            }
        } catch (valErr) {
            try {
                await this.fs.deleteFile({ path: tempFile, directory: Directory.Data });
            } catch {}
            throw new Error(`Catalog write aborted: temp file validation failed: ${valErr}`);
        }

        // 3. Backup rotation: create verified copy of existing documents.json in documents.json.bak
        try {
            const currentPrimary = await this.fs.readFile({
                path: 'documents.json',
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
            if (currentPrimary && currentPrimary.data) {
                await this.fs.writeFile({
                    path: 'documents.json.bak',
                    data: currentPrimary.data,
                    directory: Directory.Data,
                    encoding: Encoding.UTF8
                });
            }
        } catch {
            // No existing primary file yet (first save)
        }

        // 4. Safe write to primary catalog (preserves .tmp and .bak during write)
        await this.fs.writeFile({
            path: 'documents.json',
            data: jsonString,
            directory: Directory.Data,
            encoding: Encoding.UTF8
        });

        // 5. Verify primary catalog was successfully written and is uncorrupted
        try {
            const verifyPrimary = await this.fs.readFile({
                path: 'documents.json',
                directory: Directory.Data,
                encoding: Encoding.UTF8
            });
            const verifiedPrimaryDocs = this.parseCatalogData(verifyPrimary.data as string);
            if (!verifiedPrimaryDocs || verifiedPrimaryDocs.length !== this._documents.length) {
                throw new Error('Verification failed: primary catalog is invalid or incomplete after write');
            }
        } catch (verifyErr) {
            console.error('CRITICAL: Primary catalog verification failed after write:', verifyErr);
            throw new Error(`Catalog write verification failed: ${verifyErr}`);
        }

        // 6. Only remove temporary file AFTER primary is completely written and verified
        try {
            await this.fs.deleteFile({ path: tempFile, directory: Directory.Data });
        } catch {}

        if (this.currentSaveMetrics) {
            this.currentSaveMetrics.dbCatalogUpdateMs += performance.now() - tDbStart;
        }
    }

    async loadDocumentImage(filePath: string): Promise<string | null> {
        if (!filePath) return null;
        if (filePath.startsWith('data:')) return filePath;

        // Check bounded cache first to avoid redundant disk I/O and base64 allocations
        const cached = this.pageImageCache.get(filePath);
        if (cached) return cached;

        try {
            if (filePath.startsWith('blob:')) {
                const response = await fetch(filePath);
                if (!response.ok) {
                    throw new Error(`Failed to fetch blob URL (${response.status})`);
                }
                const blob = await response.blob();
                const dataUrl = await this.blobToDataUrl(blob);
                this.pageImageCache.set(filePath, dataUrl);
                return dataUrl;
            }

            let readFile;
            try {
                readFile = await this.fs.readFile({
                    path: filePath,
                    directory: Directory.Data
                });
            } catch (dataErr) {
                // If not in Data directory, check Cache directory
                readFile = await this.fs.readFile({
                    path: filePath,
                    directory: Directory.Cache
                });
            }

            // Determine mime type from extension
            const ext = filePath.split('.').pop()?.toLowerCase();
            const mimeType = ext === 'pdf' ? 'application/pdf' : 'image/jpeg';
            let dataUrl: string;

            if (readFile.data instanceof Blob) {
                dataUrl = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onloadend = () => resolve(reader.result as string);
                    reader.onerror = reject;
                    reader.readAsDataURL(readFile.data as Blob);
                });
            } else if (typeof readFile.data === 'string') {
                if (readFile.data.startsWith('data:')) {
                    dataUrl = readFile.data;
                } else {
                    dataUrl = `data:${mimeType};base64,${readFile.data}`;
                }
            } else {
                dataUrl = '';
            }

            this.pageImageCache.set(filePath, dataUrl);
            return dataUrl;
        } catch (e) {
            console.error('Error loading file', filePath, e);
            return null;
        }
    }

    /**
     * Resolves a file path, virtual PDF page ('pdf:N'), or data URL to a full data URL, utilizing the bounded memory cache.
     */
    async resolvePageDataUrl(pathOrDataUrl: string): Promise<string> {
        if (!pathOrDataUrl) return '';
        if (pathOrDataUrl.startsWith('data:')) return pathOrDataUrl;

        if (pathOrDataUrl.startsWith('pdf:')) {
            const cached = this.pageImageCache.get(pathOrDataUrl);
            if (cached) return cached;
            const pageNum = parseInt(pathOrDataUrl.split(':')[1], 10);
            const rendered = await this.renderPdfSessionPage(pageNum);
            if (rendered) {
                this.pageImageCache.set(pathOrDataUrl, rendered);
            }
            return rendered;
        }

        const loaded = await this.loadDocumentImage(pathOrDataUrl);
        return loaded || '';
    }

    /**
     * Internal helper to save a thumbnail to the filesystem and verify its write (Req 8).
     */
    public async saveThumbnailToFile(base64: string): Promise<string> {
        const timestamp = new Date().getTime();
        const fileName = `thumb_${timestamp}_${Math.floor(Math.random() * 1000)}.jpg`;

        await this.fs.writeFile({
            path: fileName,
            data: base64,
            directory: Directory.Data
        });

        // Verify thumbnail file write (Req 8)
        try {
            const stat = await this.fs.stat({ path: fileName, directory: Directory.Data });
            if (!stat || stat.size === 0) {
                throw new Error(`Failed to verify written thumbnail file: ${fileName}`);
            }
        } catch (statErr: any) {
            if (statErr?.message?.includes('verify')) {
                throw statErr;
            }
        }

        return fileName;
    }

    /**
     * Converts a thumbnail file path to a URL that can be used in <img> tags.
     */
    async resolveThumbnailUrl(doc: ScannedDocument): Promise<string> {
        if (!doc.thumbnail) return '';
        if (doc.thumbnail.startsWith('data:')) return doc.thumbnail;

        // Web needs Data URL because convertFileSrc is finicky with IndexedDB
        const isWeb = !Capacitor.isNativePlatform();
        if (isWeb) {
            const data = await this.loadDocumentImage(doc.thumbnail);
            return data || '';
        } else {
            // On native platforms, get the full URI first
            try {
                const uriResult = await this.fs.getUri({
                    path: doc.thumbnail,
                    directory: Directory.Data
                });
                return Capacitor.convertFileSrc(uriResult.uri);
            } catch (e) {
                console.error('Error resolving thumbnail URI', e);
                return '';
            }
        }
    }

    /**
     * Extracts images from a base64 PDF string.
     * Uses incremental rendering, bounded memory caching, and explicit cleanup.
     * For large PDFs, pages can be saved directly to temporary cache files to prevent JS heap exhaustion.
     */
    async extractPagesFromPDFData(
        base64Data: string,
        options?: PDFExtractionOptions
    ): Promise<string[]> {
        // Convert base64 to Uint8Array/ArrayBuffer
        const binaryString = atob(base64Data.split(',')[1] || base64Data);
        const len = binaryString.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }

        const pdf = await pdfjsLib.getDocument({
            data: bytes.buffer,
            password: options?.password
        }).promise;
        const totalPages = pdf.numPages;

        // Virtualized PDF session: for documents > 10 pages, return instant page references
        if (options?.virtualize && totalPages > 10) {
            await this.closePdfSession();
            this.activePdfSession = {
                pdf,
                totalPages,
                base64Data,
                password: options?.password,
                wasPasswordProtected: !!options?.password
            };
            return Array.from({ length: totalPages }, (_, i) => `pdf:${i + 1}`);
        }

        const pages: string[] = [];
        const scale = options?.scale ?? 2.0;
        const quality = options?.quality ?? 0.92;
        const saveToFiles = options?.saveToTempFiles ?? (totalPages > 4);

        try {
            for (let i = 1; i <= totalPages; i++) {
                if (options?.abortSignal?.aborted) {
                    throw new DOMException('PDF extraction aborted', 'AbortError');
                }

                const page = await pdf.getPage(i);
                try {
                    let viewport = page.getViewport({ scale });
                    const maxDim = 2500;
                    if (viewport.width > maxDim || viewport.height > maxDim) {
                        const adjustedScale = Math.min(maxDim / (viewport.width / scale), maxDim / (viewport.height / scale));
                        viewport = page.getViewport({ scale: adjustedScale });
                    }

                    const canvas = document.createElement('canvas');
                    try {
                        canvas.width = viewport.width;
                        canvas.height = viewport.height;
                        const context = canvas.getContext('2d')!;

                        await page.render({
                            canvasContext: context,
                            viewport: viewport,
                            canvas: canvas
                        }).promise;

                        const dataUrl = canvas.toDataURL('image/jpeg', quality);

                        if (saveToFiles) {
                            const tempFileName = `temp_page_${Date.now()}_${i}_${Math.floor(Math.random() * 10000)}.jpg`;
                            await this.fs.writeFile({
                                path: tempFileName,
                                data: dataUrl,
                                directory: Directory.Cache
                            });
                            this.registerTempFile(tempFileName);
                            pages.push(tempFileName);
                        } else {
                            pages.push(dataUrl);
                        }
                    } finally {
                        releaseCanvas(canvas);
                    }
                } finally {
                    page.cleanup();
                }

                if (options?.onProgress) {
                    options.onProgress(i, totalPages);
                }

                if (i % 2 === 0) {
                    await new Promise(r => setTimeout(r, 0));
                }
            }
            return pages;
        } finally {
            if (!this.activePdfSession || this.activePdfSession.pdf !== pdf) {
                try {
                    await pdf.cleanup();
                    await pdf.destroy();
                } catch (e) {
                    console.warn('PDF cleanup/destroy error:', e);
                }
            }
        }
    }

    // Active Editor State Methods
    setActiveDocument(state: ActiveDocumentState) {
        this._activeDocument = state;
    }

    getActiveDocument(): ActiveDocumentState | null {
        return this._activeDocument;
    }

    clearActiveDocument() {
        this._activeDocument = null;
    }

    // Edge Detection State Methods
    setEdgeDetectionState(state: EdgeDetectionState) {
        this._edgeDetectionState = state;
    }

    getEdgeDetectionState(): EdgeDetectionState | null {
        return this._edgeDetectionState;
    }

    clearEdgeDetectionState() {
        this._edgeDetectionState = null;
    }

    /**
     * Captures a photo using the device camera.
     * @returns Promise<Photo> The captured photo object containing the dataUrl.
     */
    async takePhoto(): Promise<Photo> {
        return await Camera.getPhoto({
            quality: 90,
            resultType: CameraResultType.DataUrl,
            source: CameraSource.Camera,
        });
    }

    /**
     * Pick multiple images from device photo gallery.
     */
    async pickImages(): Promise<GalleryPhotos> {
        return await Camera.pickImages({
            quality: 90,
            limit: 0
        });
    }

    /**
     * Convert a GalleryPhoto into a data URL for processing.
     */
    async readGalleryPhotoAsDataUrl(photo: GalleryPhoto): Promise<string> {
        if (photo.webPath) {
            const response = await fetch(photo.webPath);
            const blob = await response.blob();
            return await this.blobToDataUrl(blob);
        } else if (photo.path) {
            const file = await this.fs.readFile({
                path: photo.path
            });
            const ext = photo.format || 'jpeg';
            return `data:image/${ext};base64,${file.data}`;
        }
        throw new Error('No path available for gallery photo');
    }

    /**
     * Helper to convert Blob to base64 Data URL.
     */
    blobToDataUrl(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    /**
     * Helper to convert File to base64 Data URL.
     */
    fileToDataUrl(file: File): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    /**
     * Loads an image from a Data URL or filesystem path into a canvas element.
     * Resizes the canvas to fit within maxWidth and bounded pixel limits (prevents browser canvas allocation failure).
     * 
     * @param canvas The HTMLCanvasElement to draw on.
     * @param dataUrlOrPath The base64 data URL or relative file path of the image.
     * @param maxWidth Maximum width in pixels (default: 2500px).
     * @returns Promise containing the original and working ImageDatas.
     */
    async loadImageToCanvas(
        canvas: HTMLCanvasElement,
        dataUrlOrPath: string,
        maxWidth: number = 2500
    ): Promise<{ original: ImageData, working: ImageData }> {
        const dataUrl = await this.resolvePageDataUrl(dataUrlOrPath);
        if (!dataUrl) {
            throw new Error(`Failed to resolve image data for canvas`);
        }

        return new Promise((resolve, reject) => {
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) {
                reject(new Error('Could not get canvas 2d context'));
                return;
            }

            const img = new Image();
            img.onload = () => {
                try {
                    let scale = Math.min(1, maxWidth / img.width);
                    let w = Math.round(img.width * scale);
                    let h = Math.round(img.height * scale);

                    // Clamp to max 16 Megapixels to prevent mobile GPU/canvas crashes
                    const MAX_PIXELS = 16000000;
                    if (w * h > MAX_PIXELS) {
                        const areaScale = Math.sqrt(MAX_PIXELS / (w * h));
                        w = Math.round(w * areaScale);
                        h = Math.round(h * areaScale);
                    }

                    canvas.width = Math.max(1, w);
                    canvas.height = Math.max(1, h);

                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

                    // Free image element buffer
                    img.src = '';

                    const original = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    const working = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    resolve({ original, working });
                } catch (err) {
                    // Recover gracefully from memory pressure
                    console.warn('Canvas allocation warning under memory pressure, retrying scaled:', err);
                    try {
                        canvas.width = Math.max(1, Math.round(canvas.width / 2));
                        canvas.height = Math.max(1, Math.round(canvas.height / 2));
                        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                        img.src = '';
                        const original = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        const working = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        resolve({ original, working });
                    } catch (retryErr) {
                        img.src = '';
                        reject(retryErr);
                    }
                }
            };
            img.onerror = (err) => {
                img.src = '';
                reject(err);
            };
            img.src = dataUrl;
        });
    }

    /**
     * Fast, lightweight on-demand thumbnail generator.
     * Generates a small JPEG (~160px width, 0.65 quality, ~3KB) and immediately frees the temporary canvas.
     */
    async createThumbnail(dataUrlOrPath: string, maxWidth: number = 160, quality: number = 0.65): Promise<string> {
        if (dataUrlOrPath.startsWith('pdf:')) {
            const pageNum = parseInt(dataUrlOrPath.split(':')[1], 10);
            return await this.renderPdfSessionThumbnail(pageNum, maxWidth, quality);
        }

        const tempCanvas = document.createElement('canvas');
        try {
            await this.loadImageToCanvas(tempCanvas, dataUrlOrPath, maxWidth);
            return tempCanvas.toDataURL('image/jpeg', quality);
        } finally {
            releaseCanvas(tempCanvas);
        }
    }

    /**
     * Generates a filtered thumbnail using Web Worker in bounded memory.
     * Temporary canvases and ImageData are strictly released after generation.
     */
    async createFilteredThumbnail(
        dataUrlOrPath: string,
        filter: FilterType,
        maxWidth: number = 160,
        quality: number = 0.65,
        options?: FilterOptions
    ): Promise<string> {
        let baseThumb: string;
        if (dataUrlOrPath.startsWith('pdf:')) {
            const pageNum = parseInt(dataUrlOrPath.split(':')[1], 10);
            baseThumb = await this.renderPdfSessionThumbnail(pageNum, maxWidth, quality);
        } else {
            const tempCanvas = document.createElement('canvas');
            try {
                await this.loadImageToCanvas(tempCanvas, dataUrlOrPath, maxWidth);
                baseThumb = tempCanvas.toDataURL('image/jpeg', quality);
            } finally {
                releaseCanvas(tempCanvas);
            }
        }

        const hasManual = options?.manualAdjustments && !isDefaultAdjustments(options.manualAdjustments);
        if (filter === 'original' && !hasManual) {
            return baseThumb;
        }

        const filterCanvas = document.createElement('canvas');
        try {
            const { original } = await this.loadImageToCanvas(filterCanvas, baseThumb, maxWidth);
            const filteredData = await this.applyFilterOffThread(original, filter, false, options);
            const ctx = filterCanvas.getContext('2d');
            if (ctx && filteredData) {
                ctx.putImageData(filteredData, 0, 0);
            }
            return filterCanvas.toDataURL('image/jpeg', quality);
        } finally {
            releaseCanvas(filterCanvas);
        }
    }

    /**
     * Applies a specific image filter to the canvas.
     * Always starts from the original image data to prevent quality degradation.
     * 
     * @param canvas The canvas to apply the filter to.
     * @param filter The type of filter to apply ('original', 'grayscale', 'adaptive-threshold').
     * @param originalData The original, unmodified ImageData.
     */
    applyFilter(
        canvas: HTMLCanvasElement,
        filter: FilterType,
        originalData: ImageData,
        options?: FilterOptions
    ): void {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx || !originalData) return;

        const hasManual = options?.manualAdjustments && !isDefaultAdjustments(options.manualAdjustments);
        if (filter === 'original' && !hasManual) {
            ctx.putImageData(originalData, 0, 0);
            return;
        }

        // Reset to original first to avoid cumulative errors
        const workingData = new ImageData(
            new Uint8ClampedArray(originalData.data),
            originalData.width,
            originalData.height
        );

        this.applyFilterToBuffer(workingData.data, originalData.width, originalData.height, filter, options);
        ctx.putImageData(workingData, 0, 0);
    }

    /**
     * Executes image filter logic off the main UI thread using the background Web Worker.
     * If Web Worker is unavailable, falls back gracefully to non-blocking execution on main thread.
     */
    applyFilterOffThread(
        originalData: ImageData,
        filter: FilterType,
        transferable: boolean = false,
        options?: FilterOptions
    ): Promise<ImageData> {
        const hasManual = options?.manualAdjustments && !isDefaultAdjustments(options.manualAdjustments);
        if (filter === 'original' && !hasManual) {
            return Promise.resolve(originalData);
        }

        const w = Math.floor(originalData.width);
        const h = Math.floor(originalData.height);

        const worker = this.getOrCreateFilterWorker();
        if (!worker) {
            const workingData = new ImageData(
                new Uint8ClampedArray(originalData.data),
                w,
                h
            );
            this.applyFilterToBuffer(workingData.data, w, h, filter, options);
            return Promise.resolve(workingData);
        }

        return new Promise<ImageData>((resolve) => {
            const id = ++this.nextFilterWorkerId;
            this.filterWorkerCallbacks.set(id, {
                resolve: (res) => {
                    if (res.imageData) {
                        resolve(res.imageData);
                    } else {
                        const workingData = new ImageData(
                            new Uint8ClampedArray(originalData.data),
                            w,
                            h
                        );
                        this.applyFilterToBuffer(workingData.data, w, h, filter, options);
                        resolve(workingData);
                    }
                },
                reject: (err) => {
                    console.warn('[DocProcessingService] Filter worker failed, using main thread fallback:', err);
                    const workingData = new ImageData(
                        new Uint8ClampedArray(originalData.data),
                        w,
                        h
                    );
                    this.applyFilterToBuffer(workingData.data, w, h, filter, options);
                    resolve(workingData);
                },
                width: w,
                height: h
            });

            // Transfer buffer with 0 byte copying when transferable is requested
            const buffer = transferable ? originalData.data.buffer : originalData.data.slice().buffer;
            const sentAt = performance.now();

            worker.postMessage({
                id,
                filter,
                width: w,
                height: h,
                buffer,
                sentAt,
                encodeJpeg: false,
                thresholdC: options?.thresholdC,
                brightnessAmount: options?.brightnessAmount,
                manualAdjustments: options?.manualAdjustments
            }, [buffer]);
        });
    }

    /**
     * Executes image filter logic and encodes to JPEG in the background Web Worker via OffscreenCanvas.
     * If worker OffscreenCanvas JPEG encoding is unsupported or fails, falls back gracefully to returning
     * filtered ImageData for main-thread encoding.
     */
    applyFilterAndEncodeOffThread(
        originalData: ImageData,
        filter: FilterType,
        quality: number = 0.85,
        transferable: boolean = false,
        encode1BitFlate: boolean = false,
        forPdf: boolean = false,
        options?: FilterOptions
    ): Promise<{
        jpegBytes?: Uint8Array;
        flateBytes?: Uint8Array;
        is1BitFlate?: boolean;
        isFlate?: boolean;
        colorSpace?: string;
        bitsPerComponent?: number;
        isCompressed?: boolean;
        width?: number;
        height?: number;
        imageData?: ImageData;
        fallback: boolean;
    }> {
        const w = Math.floor(originalData.width);
        const h = Math.floor(originalData.height);

        const worker = this.getOrCreateFilterWorker();
        if (!worker) {
            const workingData = new ImageData(
                new Uint8ClampedArray(originalData.data),
                w,
                h
            );
            if (filter !== 'original') {
                this.applyFilterToBuffer(workingData.data, w, h, filter, options);
            }
            if (forPdf) {
                if (filter === 'adaptive-threshold') {
                    const rowStride = Math.ceil(w / 8);
                    const bitPacked = new Uint8Array(rowStride * h);
                    bitPacked.fill(0xFF);
                    for (let y = 0; y < h; y++) {
                        const rowOffset = y * rowStride;
                        const srcOffset = y * w * 4;
                        for (let x = 0; x < w; x++) {
                            if (workingData.data[srcOffset + (x * 4)] === 0) {
                                bitPacked[rowOffset + (x >> 3)] &= ~(1 << (7 - (x & 7)));
                            }
                        }
                    }
                    return Promise.resolve({
                        flateBytes: bitPacked,
                        is1BitFlate: true,
                        isFlate: true,
                        colorSpace: 'DeviceGray',
                        bitsPerComponent: 1,
                        isCompressed: false,
                        width: w,
                        height: h,
                        fallback: true
                    });
                }
                const isGrayscale = (filter === 'grayscale' || filter === 'print-bw' || filter === 'high-contrast');
                if (isGrayscale) {
                    const grayBytes = new Uint8Array(w * h);
                    for (let i = 0, g = 0; i < workingData.data.length; i += 4, g++) {
                        grayBytes[g] = workingData.data[i];
                    }
                    return Promise.resolve({
                        flateBytes: grayBytes,
                        is1BitFlate: false,
                        isFlate: true,
                        colorSpace: 'DeviceGray',
                        bitsPerComponent: 8,
                        isCompressed: false,
                        width: w,
                        height: h,
                        fallback: true
                    });
                }
            }
            return Promise.resolve({ imageData: workingData, fallback: true });
        }

        return new Promise<{
            jpegBytes?: Uint8Array;
            flateBytes?: Uint8Array;
            is1BitFlate?: boolean;
            isFlate?: boolean;
            colorSpace?: string;
            bitsPerComponent?: number;
            isCompressed?: boolean;
            width?: number;
            height?: number;
            imageData?: ImageData;
            fallback: boolean;
        }>((resolve) => {
            const id = ++this.nextFilterWorkerId;
            this.filterWorkerCallbacks.set(id, {
                resolve,
                reject: (err) => {
                    console.warn('[DocProcessingService] Filter worker failed, using main thread fallback:', err);
                    const workingData = new ImageData(
                        new Uint8ClampedArray(originalData.data),
                        w,
                        h
                    );
                    if (filter !== 'original') {
                        this.applyFilterToBuffer(workingData.data, w, h, filter, options);
                    }
                    if (forPdf) {
                        if (filter === 'adaptive-threshold') {
                            const rowStride = Math.ceil(w / 8);
                            const bitPacked = new Uint8Array(rowStride * h);
                            bitPacked.fill(0xFF);
                            for (let y = 0; y < h; y++) {
                                const rowOffset = y * rowStride;
                                const srcOffset = y * w * 4;
                                for (let x = 0; x < w; x++) {
                                    if (workingData.data[srcOffset + (x * 4)] === 0) {
                                        bitPacked[rowOffset + (x >> 3)] &= ~(1 << (7 - (x & 7)));
                                    }
                                }
                            }
                            resolve({
                                flateBytes: bitPacked,
                                is1BitFlate: true,
                                isFlate: true,
                                colorSpace: 'DeviceGray',
                                bitsPerComponent: 1,
                                isCompressed: false,
                                width: w,
                                height: h,
                                fallback: true
                            });
                            return;
                        }
                        const isGrayscale = (filter === 'grayscale' || filter === 'print-bw' || filter === 'high-contrast');
                        if (isGrayscale) {
                            const grayBytes = new Uint8Array(w * h);
                            for (let i = 0, g = 0; i < workingData.data.length; i += 4, g++) {
                                grayBytes[g] = workingData.data[i];
                            }
                            resolve({
                                flateBytes: grayBytes,
                                is1BitFlate: false,
                                isFlate: true,
                                colorSpace: 'DeviceGray',
                                bitsPerComponent: 8,
                                isCompressed: false,
                                width: w,
                                height: h,
                                fallback: true
                            });
                            return;
                        }
                    }
                    resolve({ imageData: workingData, fallback: true });
                },
                width: w,
                height: h
            });

            const buffer = (transferable && !encode1BitFlate && !forPdf) ? originalData.data.buffer : originalData.data.slice().buffer;
            const sentAt = performance.now();

            worker.postMessage({
                id,
                filter,
                width: w,
                height: h,
                buffer,
                sentAt,
                encodeJpeg: !encode1BitFlate,
                encode1BitFlate,
                quality,
                forPdf,
                thresholdC: options?.thresholdC,
                brightnessAmount: options?.brightnessAmount,
                manualAdjustments: options?.manualAdjustments
            }, [buffer]);
        });
    }

    /**
     * Executes image filter logic directly on pixel buffer in-place.
     */
    public applyFilterToBuffer(
        data: Uint8ClampedArray,
        width: number,
        height: number,
        filter: FilterType,
        options?: FilterOptions
    ): void {
        if (options?.manualAdjustments && filter === 'adaptive-threshold') {
            this.applyManualAdjustments(data, width, height, options.manualAdjustments);
        }

        if (filter === 'grayscale') {
            this.applyGrayscale(data);
        } else if (filter === 'adaptive-threshold') {
            this.applyAdaptiveThresholdData(data, width, height, options?.thresholdC ?? 7);
        } else if (filter === 'high-contrast') {
            this.applyHighContrast(data);
        } else if (filter === 'invert') {
            this.applyInvert(data);
        } else if (filter === 'sepia') {
            this.applySepia(data);
        } else if (filter === 'brightness') {
            this.applyBrightness(data, options?.brightnessAmount ?? 40);
        } else if (filter === 'vibrant') {
            this.applyVibrant(data);
        } else if (filter === 'print-bw') {
            this.applyPrintBW(data);
        }

        if (options?.manualAdjustments && filter !== 'adaptive-threshold') {
            this.applyManualAdjustments(data, width, height, options.manualAdjustments);
        }
    }

    /**
     * Applies manual adjustments (brightness, contrast, sharpness, saturation) to pixel buffer.
     */
    public applyManualAdjustments(
        data: Uint8ClampedArray,
        width: number,
        height: number,
        adjustments: ManualAdjustments
    ): void {
        const { brightness = 0, contrast = 0, sharpness = 0, saturation = 0 } = adjustments;
        if (brightness === 0 && contrast === 0 && sharpness === 0 && saturation === 0) {
            return;
        }

        const len = data.length;
        const w = width;
        const h = height;

        // 1. Sharpness (3x3 Laplacian unsharp mask)
        if (sharpness > 0) {
            const k = (sharpness / 100) * 0.8;
            const copy = new Uint8ClampedArray(data);
            for (let y = 1; y < h - 1; y++) {
                const rowIdx = y * w;
                const topRowIdx = (y - 1) * w;
                const bottomRowIdx = (y + 1) * w;
                for (let x = 1; x < w - 1; x++) {
                    const idx = (rowIdx + x) * 4;
                    const topIdx = (topRowIdx + x) * 4;
                    const botIdx = (bottomRowIdx + x) * 4;
                    const leftIdx = (rowIdx + (x - 1)) * 4;
                    const rightIdx = (rowIdx + (x + 1)) * 4;

                    for (let c = 0; c < 3; c++) {
                        const center = copy[idx + c];
                        const neighborSum = copy[topIdx + c] + copy[botIdx + c] + copy[leftIdx + c] + copy[rightIdx + c];
                        const diff = (center * 4) - neighborSum;
                        const val = center + k * diff;
                        data[idx + c] = val < 0 ? 0 : (val > 255 ? 255 : val);
                    }
                }
            }
        }

        // 2. Saturation
        if (saturation !== 0) {
            const sFactor = 1 + (saturation / 100);
            for (let i = 0; i < len; i += 4) {
                const r = data[i], g = data[i + 1], b = data[i + 2];
                const gray = 0.299 * r + 0.587 * g + 0.114 * b;
                const nr = gray + sFactor * (r - gray);
                const ng = gray + sFactor * (g - gray);
                const nb = gray + sFactor * (b - gray);
                data[i] = nr < 0 ? 0 : (nr > 255 ? 255 : nr);
                data[i + 1] = ng < 0 ? 0 : (ng > 255 ? 255 : ng);
                data[i + 2] = nb < 0 ? 0 : (nb > 255 ? 255 : nb);
            }
        }

        // 3. Contrast & Brightness combined via precomputed 256-byte LUT
        if (contrast !== 0 || brightness !== 0) {
            const lut = new Uint8Array(256);
            const cFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
            const bAdd = brightness * 2.55;
            for (let i = 0; i < 256; i++) {
                let val = cFactor * (i - 128) + 128 + bAdd;
                lut[i] = val < 0 ? 0 : (val > 255 ? 255 : Math.round(val));
            }

            for (let i = 0; i < len; i += 4) {
                data[i] = lut[data[i]];
                data[i + 1] = lut[data[i + 1]];
                data[i + 2] = lut[data[i + 2]];
            }
        }
    }

    /**
     * Applies grayscale filter using perceptual luminance conversion (ITU-R BT.601).
     */
    private applyGrayscale(data: Uint8ClampedArray) {
        for (let i = 0; i < data.length; i += 4) {
            const gray = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
            data[i] = data[i + 1] = data[i + 2] = gray;
        }
    }

    /**
     * Applies "Print B&W" filter.
     * darker text/midtones for better printing while preserving image visibility.
     * Uses Gamma Correction.
     */
    private applyPrintBW(data: Uint8ClampedArray) {
        const gamma = 1.4; // Gamma value > 1 darkens midtones/shadows
        const gammaCorrection = 1 / gamma;

        // Pre-calculate look-up table for performance
        const lut = new Uint8Array(256);
        for (let i = 0; i < 256; i++) {
            lut[i] = 255 * Math.pow(i / 255, gamma); // Actually we want to darken, so we raise to power gamma directly if input is normalized 0-1.
            // Wait, standard Gamma correction is usually Out = In^(1/gamma) to brighten.
            // To DARKEN, we want Out < In for In < 1. 
            // If In=0.5, Out=0.5^1.4 ≈ 0.37 (darker). 
            // So we use power of gamma, no inversion needed if gamma > 1.
        }

        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];

            // 1. Convert to grayscale using luminance (more accurate than average)
            const gray = 0.299 * r + 0.587 * g + 0.114 * b;

            // 2. Apply darkness lookup
            const enhanced = lut[Math.floor(gray)];

            data[i] = data[i + 1] = data[i + 2] = enhanced;
        }
    }

    /**
     * Applies gentle high contrast filter - enhances contrast with perceptual luminance
     * without aggressive midtone clipping, preserving faint text and fine lines.
     */
    private applyHighContrast(data: Uint8ClampedArray) {
        const factor = 1.3;
        for (let i = 0; i < data.length; i += 4) {
            const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            let enhanced = factor * (gray - 128) + 128;
            enhanced = enhanced < 0 ? 0 : (enhanced > 255 ? 255 : enhanced);
            data[i] = data[i + 1] = data[i + 2] = enhanced | 0;
        }
    }

    /**
     * Inverts image colors (negative effect).
     */
    private applyInvert(data: Uint8ClampedArray) {
        for (let i = 0; i < data.length; i += 4) {
            data[i] = 255 - data[i];
            data[i + 1] = 255 - data[i + 1];
            data[i + 2] = 255 - data[i + 2];
        }
    }

    /**
     * Applies sepia tone filter.
     */
    private applySepia(data: Uint8ClampedArray) {
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];

            data[i] = Math.min(255, (r * 0.393) + (g * 0.769) + (b * 0.189));
            data[i + 1] = Math.min(255, (r * 0.349) + (g * 0.686) + (b * 0.168));
            data[i + 2] = Math.min(255, (r * 0.272) + (g * 0.534) + (b * 0.131));
        }
    }

    /**
     * Increases brightness while preserving dark text.
     */
    private applyBrightness(data: Uint8ClampedArray, amount: number = 40) {
        for (let i = 0; i < data.length; i += 4) {
            data[i] = Math.min(255, data[i] + Math.round(amount * (data[i] / 255)));
            data[i + 1] = Math.min(255, data[i + 1] + Math.round(amount * (data[i + 1] / 255)));
            data[i + 2] = Math.min(255, data[i + 2] + Math.round(amount * (data[i + 2] / 255)));
        }
    }

    /**
     * Enhances color vibrancy - good for colored documents.
     */
    private applyVibrant(data: Uint8ClampedArray) {
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];

            // Increase saturation
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const delta = max - min;

            if (delta > 0) {
                const saturation = 1.5;
                const avg = (r + g + b) / 3;
                data[i] = Math.max(0, Math.min(255, avg + (r - avg) * saturation));
                data[i + 1] = Math.max(0, Math.min(255, avg + (g - avg) * saturation));
                data[i + 2] = Math.max(0, Math.min(255, avg + (b - avg) * saturation));
            }
        }
    }

    /**
     * Applies an adaptive thresholding algorithm to convert the image to binary (B&W).
     * Useful for enhancing text in documents.
     * 
     * @param imageData The ImageData object to process.
     * @param width Width of the image.
     * @param height Height of the image.
     */
    private applyAdaptiveThreshold(imageData: ImageData, width: number, height: number, C: number = 7) {
        this.applyAdaptiveThresholdData(imageData.data, width, height, C);
    }

    public applyAdaptiveThresholdData(data: Uint8ClampedArray, width: number, height: number, C: number = 7) {
        const totalPixels = width * height;
        const grayValues = new Uint8Array(totalPixels);

        // Convert to grayscale using perceptual luminance
        for (let i = 0, g = 0; i < data.length; i += 4, g++) {
            grayValues[g] = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        }

        const stride = width + 1;
        const integralSize = (width + 1) * (height + 1);
        const integral = totalPixels > 16000000 ? new Float64Array(integralSize) : new Uint32Array(integralSize);

        for (let y = 0; y < height; y++) {
            let rowSum = 0;
            const rowOffset = (y + 1) * stride;
            const prevRowOffset = y * stride;
            const grayOffset = y * width;
            for (let x = 0; x < width; x++) {
                rowSum += grayValues[grayOffset + x];
                integral[rowOffset + (x + 1)] = integral[prevRowOffset + (x + 1)] + rowSum;
            }
        }

        const windowSize = 15;
        const halfWindow = Math.floor(windowSize / 2);

        for (let y = 0; y < height; y++) {
            const y1 = y > halfWindow ? y - halfWindow : 0;
            const y2 = (y + halfWindow + 1) < height ? (y + halfWindow + 1) : height;
            const rowIdx = y * width;
            const y1Offset = y1 * stride;
            const y2Offset = y2 * stride;

            for (let x = 0; x < width; x++) {
                const x1 = x > halfWindow ? x - halfWindow : 0;
                const x2 = (x + halfWindow + 1) < width ? (x + halfWindow + 1) : width;

                const count = (x2 - x1) * (y2 - y1);
                const sum = integral[y2Offset + x2] - integral[y1Offset + x2] - integral[y2Offset + x1] + integral[y1Offset + x1];

                const localMean = sum / count;
                const pixelGray = grayValues[rowIdx + x];
                const val = pixelGray < (localMean - C) ? 0 : 255;

                const idx = (rowIdx + x) * 4;
                data[idx] = val;
                data[idx + 1] = val;
                data[idx + 2] = val;
            }
        }
    }

    /**
     * Processes a PDF file and converts each page to an image.
     * Calls the callback function for each page with the image data.
     * Ensures bounded memory and explicit resource destruction.
     * 
     * @param file The PDF file to process.
     * @param onPageProcessed Callback function called for each page with (imageDataUrl, pageNumber, totalPages).
     * @param options Optional configuration including abortSignal for cancellation.
     */
    async processPDFFile(
        file: File,
        onPageProcessed: (imageDataUrl: string, pageNum: number, totalPages: number) => void,
        options?: { abortSignal?: AbortSignal; scale?: number; quality?: number }
    ): Promise<void> {
        const arrayBuffer = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const totalPages = pdf.numPages;
        const scale = options?.scale ?? 2.0;
        const quality = options?.quality ?? 0.92;

        try {
            for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
                if (options?.abortSignal?.aborted) {
                    throw new DOMException('PDF processing aborted', 'AbortError');
                }

                const page = await pdf.getPage(pageNum);
                try {
                    let viewport = page.getViewport({ scale });
                    const maxDim = 2500;
                    if (viewport.width > maxDim || viewport.height > maxDim) {
                        const adjustedScale = Math.min(maxDim / (viewport.width / scale), maxDim / (viewport.height / scale));
                        viewport = page.getViewport({ scale: adjustedScale });
                    }

                    const canvas = document.createElement('canvas');
                    try {
                        canvas.width = viewport.width;
                        canvas.height = viewport.height;
                        const context = canvas.getContext('2d')!;

                        await page.render({
                            canvasContext: context,
                            viewport: viewport,
                            canvas: canvas
                        }).promise;

                        const imageDataUrl = canvas.toDataURL('image/jpeg', quality);
                        onPageProcessed(imageDataUrl, pageNum, totalPages);
                    } finally {
                        releaseCanvas(canvas);
                    }
                } finally {
                    page.cleanup();
                }

                await new Promise(r => setTimeout(r, 0));
            }
        } finally {
            try {
                await pdf.cleanup();
                await pdf.destroy();
            } catch (e) {
                console.warn('PDF cleanup/destroy error:', e);
            }
        }
    }

    /**
     * Exports an array of images or an asynchronous page supplier as a PDF file.
     * Streams page-by-page to keep RAM bounded, supporting progress feedback and cancellation.
     * 
     * @param imagesOrProvider Array of image data URLs/file paths, or a page supplier function (index) => Promise<string | null>.
     * @param filename The name of the PDF file (without extension).
     * @param options Optional settings for progress reporting and abort signal.
     * @returns The PDF as a blob.
     */
    async exportAsPDF(
        imagesOrProvider: string[] | ((index: number) => Promise<string | null>),
        filename: string,
        options?: PDFExportOptions
    ): Promise<Blob> {
        const isArray = Array.isArray(imagesOrProvider);
        const count = isArray ? imagesOrProvider.length : (options?.totalPages ?? 0);

        if (count === 0) {
            throw new Error('No images to export');
        }

        const pdfDoc = await PDFDocument.create();

        // Lazy source PDF document loader for vector page copying
        // (Only loaded if an unfiltered page actually requires it; never loaded for filtered exports!)
        let srcPdfDoc: PDFDocument | null = null;
        let srcPdfDocLoaded = false;

        const getSrcPdfDoc = async (): Promise<PDFDocument | null> => {
            if (srcPdfDocLoaded) return srcPdfDoc;
            srcPdfDocLoaded = true;
            if (!this.activePdfSession?.wasPasswordProtected && this.activePdfSession?.base64Data) {
                try {
                    const tParseStart = performance.now();
                    const cleanBase64 = this.activePdfSession.base64Data.split(',')[1] || this.activePdfSession.base64Data;
                    srcPdfDoc = await PDFDocument.load(cleanBase64, { ignoreEncryption: true });
                    if (this.currentSaveMetrics) {
                        this.currentSaveMetrics.pdfLoadingParsingMs += performance.now() - tParseStart;
                    }
                } catch (err) {
                    console.warn('[DocProcessingService] Could not parse source PDF for vector copy, will fallback to render:', err);
                    srcPdfDoc = null;
                }
            }
            return srcPdfDoc;
        };

        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const exportScale = options?.scale ?? config.exportScale;
        const exportQuality = options?.quality ?? 0.85;

        let lastYieldTime = performance.now();
        let lastProgressTime = 0;
        let lastReportedPercentage = -1;

        for (let i = 0; i < count; i++) {
            if (options?.abortSignal?.aborted) {
                throw new DOMException('PDF export was aborted', 'AbortError');
            }

            const rawItem = isArray ? imagesOrProvider[i] : await imagesOrProvider(i);
            if (!rawItem) continue;

            const filter: FilterType = options?.pageFilters?.[i] || 'original';
            if (this.currentSaveMetrics) {
                if (filter !== 'original') {
                    this.currentSaveMetrics.pagesWithFilters++;
                } else {
                    this.currentSaveMetrics.pagesUnfiltered++;
                }
            }

            const pageAdj = options?.pageAdjustments?.[i] || options?.manualAdjustments;
            const hasManual = pageAdj && !isDefaultAdjustments(pageAdj);
            const pageFilterOptions: FilterOptions = {
                ...options?.filterOptions,
                manualAdjustments: pageAdj
            };

            // PATH 1: Ultra-fast vector copy for unfiltered PDF pages (< 0.1ms per page)
            if (typeof rawItem === 'string' && rawItem.startsWith('pdf:') && filter === 'original' && !hasManual) {
                const srcDoc = await getSrcPdfDoc();
                if (srcDoc) {
                    const pageNum = parseInt(rawItem.split(':')[1], 10);
                    if (!isNaN(pageNum) && pageNum >= 1 && pageNum <= srcDoc.getPageCount()) {
                        const tCopyStart = performance.now();
                        const [copiedPage] = await pdfDoc.copyPages(srcDoc, [pageNum - 1]);
                        pdfDoc.addPage(copiedPage);
                        if (this.currentSaveMetrics) {
                            this.currentSaveMetrics.vectorCopyMs += performance.now() - tCopyStart;
                            this.currentSaveMetrics.vectorPathUsed = true;
                        }

                        const tEvictStart = performance.now();
                        this.pageImageCache.delete(rawItem);
                        if (this.currentSaveMetrics) {
                            this.currentSaveMetrics.cacheEvictionMs += performance.now() - tEvictStart;
                        }

                        const currentPercentage = Math.round(((i + 1) / count) * 100);
                        const shouldReport = (
                            count <= 20 ||
                            i === 0 ||
                            i === count - 1 ||
                            (currentPercentage !== lastReportedPercentage && (performance.now() - lastProgressTime >= 50))
                        );

                        if (shouldReport && options?.onProgress) {
                            lastReportedPercentage = currentPercentage;
                            lastProgressTime = performance.now();
                            const tProgStart = performance.now();
                            options.onProgress({
                                page: i + 1,
                                total: count,
                                percentage: currentPercentage
                            });
                            if (this.currentSaveMetrics) {
                                this.currentSaveMetrics.progressCallbackMs += performance.now() - tProgStart;
                            }
                        }

                        // Yield to event loop every >= 50ms to keep UI responsive and process user interactions (e.g. Cancel)
                        const now = performance.now();
                        if (now - lastYieldTime >= 50) {
                            const tYieldStart = performance.now();
                            await new Promise(r => setTimeout(r, 0));
                            if (this.currentSaveMetrics) {
                                this.currentSaveMetrics.eventLoopYieldWaitMs += performance.now() - tYieldStart;
                            }
                            lastYieldTime = performance.now();
                        }
                        continue;
                    }
                }
            }

            // PATH 2: Filtered or raster-rendered PDF page
            if (this.activePdfSession && typeof rawItem === 'string' && rawItem.startsWith('pdf:')) {
                const pageNum = parseInt(rawItem.split(':')[1], 10);
                if (!isNaN(pageNum) && pageNum >= 1 && pageNum <= this.activePdfSession.totalPages) {
                    let pageWidth = 0;
                    let pageHeight = 0;
                    try {
                        const origPage = await this.activePdfSession.pdf.getPage(pageNum);
                        const unscaled = origPage.getViewport({ scale: 1.0 });
                        pageWidth = unscaled.width;
                        pageHeight = unscaled.height;
                    } catch (e) { }

                    const jpegBytes = await this.renderAndFilterPdfPage(pageNum, filter, exportScale, exportQuality, true, pageFilterOptions);
                    if (!jpegBytes) {
                        throw new Error(`Failed to render and encode PDF page ${pageNum}`);
                    }
                    if (filter === 'adaptive-threshold' && !(jpegBytes as any).is1BitFlate) {
                        throw new Error(`Encoding validation failed: PDF page ${pageNum} with filter '${filter}' was not encoded as 1-bit Flate.`);
                    }
                    if ((filter === 'print-bw' || filter === 'grayscale' || filter === 'high-contrast') &&
                        (!(jpegBytes as any).isFlate || (jpegBytes as any).colorSpace !== 'DeviceGray' || (jpegBytes as any).bitsPerComponent !== 8)) {
                        throw new Error(`Encoding validation failed: PDF page ${pageNum} with filter '${filter}' was not encoded as 8-bit DeviceGray Flate.`);
                    }
                    const tEmbedStart = performance.now();
                    let image: PDFImage;
                    if ((jpegBytes as any).is1BitFlate || (jpegBytes as any).isFlate) {
                        const embedder = new FlateImageEmbedder(
                            jpegBytes,
                            (jpegBytes as any).width,
                            (jpegBytes as any).height,
                            (jpegBytes as any).colorSpace || 'DeviceGray',
                            (jpegBytes as any).bitsPerComponent || ((jpegBytes as any).is1BitFlate ? 1 : 8),
                            (jpegBytes as any).isCompressed !== false,
                            (jpegBytes as any).is1BitFlate ? [0, 1] : undefined
                        );
                        const ref = pdfDoc.context.nextRef();
                        image = PDFImage.of(ref, pdfDoc, embedder as any);
                        (pdfDoc as any).images.push(image);
                    } else {
                        image = await pdfDoc.embedJpg(jpegBytes);
                    }
                    const finalW = pageWidth > 0 ? pageWidth : image.width;
                    const finalH = pageHeight > 0 ? pageHeight : image.height;
                    const page = pdfDoc.addPage([finalW, finalH]);
                    page.drawImage(image, {
                        x: 0,
                        y: 0,
                        width: finalW,
                        height: finalH,
                    });
                    if (this.currentSaveMetrics) {
                        this.currentSaveMetrics.pdfEmbeddingMs += performance.now() - tEmbedStart;
                    }
                    const tEvictStart = performance.now();
                    this.pageImageCache.delete(rawItem);
                    if (this.currentSaveMetrics) {
                        this.currentSaveMetrics.cacheEvictionMs += performance.now() - tEvictStart;
                    }

                    if (options?.onProgress) {
                        const tProgStart = performance.now();
                        options.onProgress({
                            page: i + 1,
                            total: count,
                            percentage: Math.round(((i + 1) / count) * 100)
                        });
                        if (this.currentSaveMetrics) {
                            this.currentSaveMetrics.progressCallbackMs += performance.now() - tProgStart;
                        }
                    }

                    const tYieldStart = performance.now();
                    await new Promise(r => setTimeout(r, 0));
                    if (this.currentSaveMetrics) {
                        this.currentSaveMetrics.eventLoopYieldWaitMs += performance.now() - tYieldStart;
                    }
                    continue;
                }
            }

            // PATH 3: Standard image file or data URL (single-pass, zero disk intermediate)
            let bytes: Uint8Array | null = null;
            let isPng = false;

            if (filter === 'original') {
                let resolved = rawItem;
                if (!resolved.startsWith('data:')) {
                    const tResStart = performance.now();
                    const loaded = await this.resolvePageDataUrl(rawItem);
                    if (this.currentSaveMetrics) {
                        this.currentSaveMetrics.pageResolutionMs += performance.now() - tResStart;
                    }
                    if (loaded) resolved = loaded;
                }

                if (resolved && resolved.startsWith('data:')) {
                    if (resolved.startsWith('data:application/pdf')) {
                        console.warn('Skipping PDF attempt to embed in PDF via image embedding. Use merge instead.');
                        continue;
                    }
                    isPng = resolved.includes('image/png');
                    const base64Data = resolved.split(',')[1];
                    const binary = atob(base64Data);
                    const bLen = binary.length;
                    const u8 = new Uint8Array(bLen);
                    for (let b = 0; b < bLen; b++) u8[b] = binary.charCodeAt(b);
                    bytes = u8;
                }
            } else {
                bytes = await this.renderAndFilterImagePage(rawItem, filter, exportQuality, true, pageFilterOptions);
            }

            if (!bytes) {
                throw new Error(`Failed to process and embed page ${i + 1}`);
            }
            if (filter === 'adaptive-threshold' && !(bytes as any).is1BitFlate) {
                throw new Error(`Encoding validation failed: Page ${i + 1} with filter '${filter}' was not encoded as 1-bit Flate.`);
            }
            if ((filter === 'print-bw' || filter === 'grayscale' || filter === 'high-contrast') &&
                (!(bytes as any).isFlate || (bytes as any).colorSpace !== 'DeviceGray' || (bytes as any).bitsPerComponent !== 8)) {
                throw new Error(`Encoding validation failed: Page ${i + 1} with filter '${filter}' was not encoded as 8-bit DeviceGray Flate.`);
            }

            const tEmbedStart = performance.now();
            let image: PDFImage;
            if ((bytes as any).is1BitFlate || (bytes as any).isFlate) {
                const embedder = new FlateImageEmbedder(
                    bytes,
                    (bytes as any).width,
                    (bytes as any).height,
                    (bytes as any).colorSpace || 'DeviceGray',
                    (bytes as any).bitsPerComponent || ((bytes as any).is1BitFlate ? 1 : 8),
                    (bytes as any).isCompressed !== false,
                    (bytes as any).is1BitFlate ? [0, 1] : undefined
                );
                const ref = pdfDoc.context.nextRef();
                image = PDFImage.of(ref, pdfDoc, embedder as any);
                (pdfDoc as any).images.push(image);
            } else {
                image = isPng ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);
            }
            const page = pdfDoc.addPage([image.width, image.height]);
            page.drawImage(image, {
                x: 0,
                y: 0,
                width: image.width,
                height: image.height,
            });
            if (this.currentSaveMetrics) {
                this.currentSaveMetrics.pdfEmbeddingMs += performance.now() - tEmbedStart;
            }

            if (isArray && rawItem.startsWith('pdf:')) {
                const tEvictStart = performance.now();
                this.pageImageCache.delete(rawItem);
                if (this.currentSaveMetrics) {
                    this.currentSaveMetrics.cacheEvictionMs += performance.now() - tEvictStart;
                }
            }

            if (options?.onProgress) {
                const tProgStart = performance.now();
                options.onProgress({
                    page: i + 1,
                    total: count,
                    percentage: Math.round(((i + 1) / count) * 100)
                });
                if (this.currentSaveMetrics) {
                    this.currentSaveMetrics.progressCallbackMs += performance.now() - tProgStart;
                }
            }

            if (i % 2 === 0) {
                const tYieldStart = performance.now();
                await new Promise(r => setTimeout(r, 0));
                if (this.currentSaveMetrics) {
                    this.currentSaveMetrics.eventLoopYieldWaitMs += performance.now() - tYieldStart;
                }
            }
        }

        const tSaveStart = performance.now();
        const pdfBytes = await pdfDoc.save();
        if (this.currentSaveMetrics) {
            this.currentSaveMetrics.pdfSerializationMs += performance.now() - tSaveStart;
        }
        const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
        if (this.currentSaveMetrics) {
            this.currentSaveMetrics.outputSizeBytes = blob.size;
        }
        return blob;
    }

    /**
     * Downloads a blob as a file.
     * 
     * @param blob The blob to download.
     * @param filename The name of the file.
     */
    /**
     * Downloads a blob as a file safely without revoking the blob URL prematurely.
     * Retains the URL for 60 seconds to ensure the browser download manager streams completely.
     */
    downloadBlob(blob: Blob, filename: string): void {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        setTimeout(() => {
            if (link.parentNode) {
                link.parentNode.removeChild(link);
            }
            URL.revokeObjectURL(url);
        }, 60000);
    }

    /**
     * Loads a document file directly as a binary Blob without intermediate Base64 strings.
     */
    async loadDocumentBlob(filePath: string): Promise<Blob | null> {
        if (!filePath) return null;
        if (filePath.startsWith('data:')) {
            return this.dataURLToBlob(filePath);
        }
        try {
            if (filePath.startsWith('blob:')) {
                const response = await fetch(filePath);
                if (!response.ok) {
                    throw new Error(`Failed to fetch blob URL (${response.status})`);
                }
                return await response.blob();
            }

            let readFile;
            try {
                readFile = await this.fs.readFile({
                    path: filePath,
                    directory: Directory.Data
                });
            } catch {
                readFile = await this.fs.readFile({
                    path: filePath,
                    directory: Directory.Cache
                });
            }

            if (readFile && readFile.data instanceof Blob) {
                return readFile.data;
            }

            if (readFile && typeof readFile.data === 'string') {
                return this.dataURLToBlob(readFile.data);
            }
            return null;
        } catch (e) {
            console.error('Failed to load document blob:', e);
            return null;
        }
    }

    /**
     * Converts a Blob to a raw base64 string without data: URI prefix for Android SAF/MediaStore.
     */
    public blobToBase64DataOnly(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
                const res = (reader.result as string) || '';
                const idx = res.indexOf(',');
                resolve(idx !== -1 ? res.substring(idx + 1) : res);
            };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    public dataURLToBlob(dataURL: string): Blob {
        if (!dataURL) return new Blob([]);
        const commaIdx = dataURL.indexOf(',');
        let mime = 'application/octet-stream';
        let base64 = dataURL;
        if (commaIdx !== -1) {
            const header = dataURL.substring(0, commaIdx);
            const mimeMatch = header.match(/:(.*?);/);
            if (mimeMatch) mime = mimeMatch[1];
            base64 = dataURL.substring(commaIdx + 1);
        }
        const binary = atob(base64);
        const len = binary.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type: mime });
    }

    /**
     * Detect document edges using the DocAligner + OpenCV hybrid pipeline.
     *
     * Primary path: DocAligner LCNet100 ONNX (runs locally, no network).
     * Fallback path: existing OpenCV Combination A detector.
     *
     * The OpenCV implementation is preserved unchanged and is invoked whenever
     * DocAligner confidence is too low or inference fails.
     *
     * @param imageDataUrl Base64 data URL of the image.
     * @returns Promise with detected corner points or null.
     */
    async detectDocumentEdges(imageDataUrl: string): Promise<Array<{ x: number; y: number }> | null> {
        const result = await this.edgeDetectionService.detectDocumentEdgesHybrid(imageDataUrl);
        return result.corners;
    }

    /**
     * Detect document edges using the legacy OpenCV-only detector.
     * Exposed for callers that need to bypass the hybrid pipeline (tests, comparison, etc.).
     *
     * @param imageDataUrl Base64 data URL of the image.
     * @returns Promise with detected corner points or null.
     */
    async detectDocumentEdgesOpenCV(imageDataUrl: string): Promise<Array<{ x: number; y: number }> | null> {
        return this.edgeDetectionService.detectDocumentEdges(imageDataUrl);
    }

    /**
     * Apply perspective transform to straighten a document using OpenCV.js.
     * 
     * @param imageDataUrl Base64 data URL of the image.
     * @param corners Four corner points of the document.
     * @returns Promise with transformed image data URL or null.
     */
    async cropAndTransform(
        imageDataUrl: string,
        corners: Array<{ x: number; y: number }>
    ): Promise<string | null> {
        return this.edgeDetectionService.perspectiveTransform(imageDataUrl, corners);
    }
}
