import { Component, ViewChild, ElementRef, OnInit, AfterViewInit, OnDestroy, inject, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonButton, IonIcon, IonSpinner, ActionSheetController, AlertController, Platform, LoadingController, ViewWillEnter } from '@ionic/angular/standalone';
import { Router, NavigationEnd } from '@angular/router';
import { Subscription, filter } from 'rxjs';
import { addIcons } from 'ionicons';
import {
    arrowBackOutline,
    checkmarkOutline,
    downloadOutline,
    imageOutline,
    documentOutline,
    chevronBackOutline,
    chevronForwardOutline,
    trashOutline,
    cropOutline,
    addOutline,
    addCircleOutline,
    cameraOutline,
    imagesOutline,
    checkmarkDoneOutline,
    contrastOutline,
    contrast,
    colorPaletteOutline,
    colorWandOutline,
    optionsOutline,
    refreshOutline,
    sparklesOutline,
    sunnyOutline,
    copyOutline
} from 'ionicons/icons';
import { DocumentProcessingService, FilterType, ScannedDocument, ManualAdjustments, isDefaultAdjustments, releaseCanvas } from '../../services/doc-processing.service';
import { DeviceCapabilityService } from '../../services/device-capability.service';
import { BoundedMemoryCache } from '../../services/bounded-cache';
import { Filesystem, Directory } from '@capacitor/filesystem';

export interface FilterOptionItem {
    type: FilterType;
    label: string;
}

@Component({
    selector: 'app-doc-editor',
    templateUrl: './doc-editor.component.html',
    styleUrls: ['./doc-editor.component.scss'],
    standalone: true,
    imports: [CommonModule, IonButton, IonIcon, IonSpinner]
})
export class DocEditorComponent implements OnInit, AfterViewInit, ViewWillEnter, OnDestroy {

    @ViewChild('canvas', { static: false })
    canvasRef!: ElementRef<HTMLCanvasElement>;

    @ViewChild('addPageInput', { static: false })
    addPageInput!: ElementRef<HTMLInputElement>;

    public readonly placeholderPixel = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="130" fill="%23222"><rect width="100%" height="100%" rx="6"/></svg>';

    public activeFilter: FilterType = 'original';
    public loading = false;
    public loadingMessage = 'Loading document...';
    public canCancel = false;
    private exportAbortController: AbortController | null = null;
    public applyAllAbortController: AbortController | null = null;

    public currentPage = 0;
    public totalPages = 0;
    public allPreviewData: string[] = []; // Lightweight thumbnails for UI strip
    private allFullResData: string[] = []; // High-res images / file paths
    public pageFilters: FilterType[] = []; // Individual filter for each page
    public wasPasswordProtected = false;

    public draggedIndex: number | null = null;
    public dragOverIndex: number | null = null;
    private touchStartIndex: number | null = null;
    private touchTargetIndex: number | null = null;
    private touchMoved = false;

    private originalImageData?: ImageData;
    private originalName?: string;
    private originalDoc?: ScannedDocument;
    private routerSub?: Subscription;

    // Filter processing state & LRU memory cache
    public isApplyingFilter = false;
    private filterSequence = 0;
    private currentRenderedFilter?: FilterType;
    private currentRenderedPage?: number;
    private filterCache = new BoundedMemoryCache<string, ImageData>({ maxEntries: 6 });

    public bwSensitivity: number = 7;
    public brightnessLevel: number = 40;
    public isInvertedView: boolean = false;

    // Manual Adjustments state
    public activeTab: 'filters' | 'adjust' = 'filters';
    public manualAdjustments: ManualAdjustments = { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
    public pageAdjustments: ManualAdjustments[] = [];
    private adjustRafId: number | null = null;

    public setTab(tab: 'filters' | 'adjust'): void {
        this.activeTab = tab;
        this.cdr.detectChanges();
    }

    public hasActiveAdjustments(): boolean {
        return !isDefaultAdjustments(this.manualAdjustments);
    }

    public onAdjustmentChange(type: keyof ManualAdjustments, event: Event): void {
        const val = parseInt((event.target as HTMLInputElement).value, 10);
        if (!isNaN(val)) {
            this.manualAdjustments[type] = val;
            this.pageAdjustments[this.currentPage] = { ...this.manualAdjustments };
            this.syncActiveDocument();
            this.debouncedReapply();
        }
    }

    public resetAdjustments(): void {
        this.manualAdjustments = { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
        this.pageAdjustments[this.currentPage] = { ...this.manualAdjustments };
        this.syncActiveDocument();
        this.reapplyActiveFilter();
    }

    private debouncedReapply(): void {
        if (this.adjustRafId) cancelAnimationFrame(this.adjustRafId);
        this.adjustRafId = requestAnimationFrame(() => {
            this.adjustRafId = null;
            this.reapplyActiveFilter();
        });
    }

    public toggleInvertView(): void {
        this.isInvertedView = !this.isInvertedView;
        this.cdr.detectChanges();
    }

    public onBwSensitivityChange(event: Event): void {
        const val = parseInt((event.target as HTMLInputElement).value, 10);
        if (!isNaN(val) && val >= 2 && val <= 20) {
            this.bwSensitivity = val;
            this.reapplyActiveFilter();
        }
    }

    public onBrightnessChange(event: Event): void {
        const val = parseInt((event.target as HTMLInputElement).value, 10);
        if (!isNaN(val) && val >= 10 && val <= 80) {
            this.brightnessLevel = val;
            this.reapplyActiveFilter();
        }
    }

    public reapplyActiveFilter(): void {
        if (!this.canvasRef || !this.originalImageData) return;
        this.filterCache.delete(this.getFilterCacheKey(this.currentPage, this.activeFilter));
        this.filterCache.delete(`${this.currentPage}_${this.activeFilter}`);
        this.currentRenderedFilter = undefined;
        this.selectFilter(this.activeFilter);
    }

    private getFilterCacheKey(pageIndex: number, filter: FilterType): string {
        const adj = this.manualAdjustments;
        const adjKey = isDefaultAdjustments(adj) ? '' : `_${adj.brightness}_${adj.contrast}_${adj.sharpness}_${adj.saturation}`;
        if (filter === 'adaptive-threshold') {
            return `${pageIndex}_${filter}_${this.bwSensitivity}${adjKey}`;
        }
        if (filter === 'brightness') {
            return `${pageIndex}_${filter}_${this.brightnessLevel}${adjKey}`;
        }
        return `${pageIndex}_${filter}${adjKey}`;
    }

    public getFilterDisplayName(filter: FilterType): string {
        switch (filter) {
            case 'grayscale': return 'Gray';
            case 'adaptive-threshold': return 'B&W';
            case 'high-contrast': return 'Contrast';
            case 'brightness': return 'Bright';
            case 'vibrant': return 'Vibrant';
            case 'sepia': return 'Sepia';
            case 'print-bw': return 'Print B&W';
            case 'invert': return 'Invert';
            default: return 'Filter';
        }
    }

    public readonly availableFilters: FilterOptionItem[] = [
        { type: 'original', label: 'Original' },
        { type: 'grayscale', label: 'Gray' },
        { type: 'adaptive-threshold', label: 'B&W' },
        { type: 'high-contrast', label: 'Contrast' },
        { type: 'brightness', label: 'Bright' },
        { type: 'vibrant', label: 'Vibrant' },
        { type: 'print-bw', label: 'Print B&W' }
    ];

    public filterPreviewUrls: { [key in FilterType]?: string } = {};
    private filterPreviewCache = new Map<string, string>();

    public getFilterPreviewUrl(filter: FilterType): string {
        return this.filterPreviewUrls[filter] || this.allPreviewData[this.currentPage] || this.placeholderPixel;
    }

    public updateFilterPreviews(): void {
        if (!this.canvasRef?.nativeElement) return;
        const cacheKeyPrefix = `${this.currentPage}_`;

        let allCached = true;
        for (const f of this.availableFilters) {
            const cached = this.filterPreviewCache.get(cacheKeyPrefix + f.type);
            if (cached) {
                this.filterPreviewUrls[f.type] = cached;
            } else {
                allCached = false;
            }
        }
        if (allCached) {
            this.cdr.detectChanges();
            return;
        }

        try {
            const sourceCanvas = this.canvasRef.nativeElement;
            if (!sourceCanvas.width || !sourceCanvas.height) return;

            const thumbW = 48;
            const thumbH = 60;
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = thumbW;
            tempCanvas.height = thumbH;
            const tempCtx = tempCanvas.getContext('2d', { willReadFrequently: true });
            if (!tempCtx) {
                releaseCanvas(tempCanvas);
                return;
            }

            // Downsample main canvas to 48x60 in-memory
            tempCtx.drawImage(sourceCanvas, 0, 0, thumbW, thumbH);
            const baseTinyData = tempCtx.getImageData(0, 0, thumbW, thumbH);

            for (const f of this.availableFilters) {
                const cached = this.filterPreviewCache.get(cacheKeyPrefix + f.type);
                if (cached) {
                    this.filterPreviewUrls[f.type] = cached;
                    continue;
                }

                if (f.type === 'original') {
                    const originalUrl = tempCanvas.toDataURL('image/jpeg', 0.65);
                    this.filterPreviewUrls[f.type] = originalUrl;
                    this.filterPreviewCache.set(cacheKeyPrefix + f.type, originalUrl);
                    continue;
                }

                const workingData = new ImageData(
                    new Uint8ClampedArray(baseTinyData.data),
                    thumbW,
                    thumbH
                );
                this.docService.applyFilterToBuffer(workingData.data, thumbW, thumbH, f.type, {
                    thresholdC: this.bwSensitivity,
                    brightnessAmount: this.brightnessLevel
                });
                tempCtx.putImageData(workingData, 0, 0);
                const previewUrl = tempCanvas.toDataURL('image/jpeg', 0.65);
                this.filterPreviewUrls[f.type] = previewUrl;
                this.filterPreviewCache.set(cacheKeyPrefix + f.type, previewUrl);
            }

            releaseCanvas(tempCanvas);
            this.cdr.detectChanges();
        } catch (err) {
            console.warn('Could not generate filter previews:', err);
        }
    }

    private docService = inject(DocumentProcessingService);
    public deviceCapabilityService = inject(DeviceCapabilityService);
    private actionSheetCtrl = inject(ActionSheetController);
    private alertCtrl = inject(AlertController);
    private loadingCtrl = inject(LoadingController);
    private platform = inject(Platform);
    private router = inject(Router);
    private cdr = inject(ChangeDetectorRef);

    constructor() {
        addIcons({
            arrowBackOutline,
            checkmarkOutline,
            downloadOutline,
            imageOutline,
            documentOutline,
            chevronBackOutline,
            chevronForwardOutline,
            trashOutline,
            cropOutline,
            addOutline,
            addCircleOutline,
            cameraOutline,
            imagesOutline,
            checkmarkDoneOutline,
            contrastOutline,
            contrast,
            colorPaletteOutline,
            colorWandOutline,
            optionsOutline,
            refreshOutline,
            sparklesOutline,
            sunnyOutline,
            copyOutline
        });
    }

    private isViewInitialized = false;
    private isRefreshing = false;
    private thumbnailQueueEpoch = 0;
    private isGeneratingThumbnails = false;

    ngOnInit() {
        this.initOrUpdateDocumentState();

        if (this.router?.events) {
            this.routerSub = this.router.events.pipe(
                filter((e): e is NavigationEnd => e instanceof NavigationEnd)
            ).subscribe((e: NavigationEnd) => {
                const url = e.urlAfterRedirects || e.url;
                if ((url === '/editor' || url.startsWith('/editor')) && this.isViewInitialized && this.canvasRef) {
                    this.refreshFromActiveDocument();
                }
            });
        }
    }

    ngOnDestroy() {
        if (this.exportAbortController) {
            this.exportAbortController.abort();
        }
        if (this.applyAllAbortController) {
            this.applyAllAbortController.abort();
        }
        if (this.routerSub) {
            this.routerSub.unsubscribe();
        }
        if (this.canvasRef?.nativeElement) {
            releaseCanvas(this.canvasRef.nativeElement);
        }
        this.originalImageData = undefined;
        this.filterCache.clear();
        this.filterPreviewCache.clear();
        this.filterPreviewUrls = {};
        this.currentRenderedFilter = undefined;
        this.currentRenderedPage = undefined;
        this.docService.closePdfSession();
    }

    async ionViewWillEnter() {
        if (!this.canvasRef) {
            return;
        }
        await this.refreshFromActiveDocument();
    }

    ngAfterViewInit() {
        this.isViewInitialized = true;
        const activeDoc = this.docService.getActiveDocument();
        if (!activeDoc) {
            console.error('No active document found');
            this.cancel();
            return;
        }

        this.loadImage();
        this.cdr.detectChanges();
    }

    public async getPageDataUrl(index: number): Promise<string> {
        const item = this.allFullResData[index];
        if (!item) return '';
        if (item.startsWith('data:') || item.startsWith('blob:')) return item;
        return await this.docService.resolvePageDataUrl(item);
    }

    private async loadImage() {
        this.loading = true;
        this.loadingMessage = 'Loading document...';

        this.allPreviewData = new Array(this.totalPages).fill('');
        await this.ensureThumbnailsForWindow(this.currentPage);

        await this.loadCurrentPage();
        this.loading = false;
        this.cdr.detectChanges();

        this.scheduleBackgroundThumbnails();
    }

    public async ensureThumbnailsForWindow(centerIndex: number): Promise<void> {
        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const windowRadius = config.tier === 'low' ? 3 : 5;
        const start = Math.max(0, centerIndex - windowRadius);
        const end = Math.min(this.totalPages - 1, centerIndex + windowRadius);

        // Memory pressure check: if heap is critical, evict thumbnails far from centerIndex
        if (this.deviceCapabilityService.isMemoryPressureCritical() && this.totalPages > 20) {
            const evictDistance = windowRadius * 2;
            for (let i = 0; i < this.totalPages; i++) {
                if (Math.abs(i - centerIndex) > evictDistance && this.allPreviewData[i]) {
                    this.allPreviewData[i] = '';
                }
            }
        }

        // Generate current page thumbnail first if missing
        if (!this.allPreviewData[centerIndex] && this.allFullResData[centerIndex]) {
            this.allPreviewData[centerIndex] = await this.docService.createThumbnail(
                this.allFullResData[centerIndex],
                config.thumbnailResolution,
                config.thumbnailQuality
            );
            this.cdr.detectChanges();
        }

        // Then generate missing thumbnails in the window
        for (let i = start; i <= end; i++) {
            if (!this.allPreviewData[i] && this.allFullResData[i]) {
                this.allPreviewData[i] = await this.docService.createThumbnail(
                    this.allFullResData[i],
                    config.thumbnailResolution,
                    config.thumbnailQuality
                );
                if (i % config.thumbnailBatchSize === 0) {
                    this.cdr.detectChanges();
                    if (config.thumbnailYieldMs > 0) {
                        await new Promise(r => setTimeout(r, config.thumbnailYieldMs));
                    }
                }
            }
        }
        this.cdr.detectChanges();
    }

    private scheduleBackgroundThumbnails() {
        const currentEpoch = ++this.thumbnailQueueEpoch;

        setTimeout(async () => {
            if (this.isGeneratingThumbnails) return;
            this.isGeneratingThumbnails = true;

            try {
                // Priority queue radiating outwards from currentPage:
                const queue: number[] = [];
                for (let offset = 1; offset < this.totalPages; offset++) {
                    const next = this.currentPage + offset;
                    const prev = this.currentPage - offset;
                    if (next < this.totalPages && !this.allPreviewData[next]) queue.push(next);
                    if (prev >= 0 && !this.allPreviewData[prev]) queue.push(prev);
                }

                const config = this.deviceCapabilityService.getAdaptiveConfig();
                let count = 0;

                for (const idx of queue) {
                    if (currentEpoch !== this.thumbnailQueueEpoch || !this.canvasRef) break;

                    if (this.deviceCapabilityService.isMemoryPressureCritical()) {
                        break;
                    }

                    if (!this.allPreviewData[idx] && this.allFullResData[idx]) {
                        this.allPreviewData[idx] = await this.docService.createThumbnail(
                            this.allFullResData[idx],
                            config.thumbnailResolution,
                            config.thumbnailQuality
                        );
                        count++;

                        // Yield generously to main UI thread every 2 thumbnails so gestures / swipes remain 60fps
                        if (count % 2 === 0) {
                            this.cdr.detectChanges();
                            await new Promise(r => setTimeout(r, Math.max(30, config.thumbnailYieldMs)));
                        }
                    }
                }
            } finally {
                this.isGeneratingThumbnails = false;
            }
        }, 150);
    }

    private initOrUpdateDocumentState() {
        const activeDoc = this.docService.getActiveDocument();
        if (!activeDoc) {
            return;
        }

        this.originalName = activeDoc.originalName;
        this.originalDoc = activeDoc.originalDoc;
        this.wasPasswordProtected = !!activeDoc.wasPasswordProtected;

        const rawImages = (activeDoc.images && activeDoc.images.length > 0)
            ? [...activeDoc.images]
            : (activeDoc.image ? [activeDoc.image] : []);

        this.allFullResData = [...rawImages];
        this.totalPages = rawImages.length;

        if (activeDoc.pageFilters && activeDoc.pageFilters.length === this.totalPages) {
            this.pageFilters = [...activeDoc.pageFilters];
        } else if (this.pageFilters.length !== this.totalPages) {
            this.pageFilters = new Array(this.totalPages).fill('original');
        }

        if (activeDoc.pageAdjustments && activeDoc.pageAdjustments.length === this.totalPages) {
            this.pageAdjustments = activeDoc.pageAdjustments.map(a => ({ ...a }));
        } else if (this.pageAdjustments.length !== this.totalPages) {
            this.pageAdjustments = Array.from({ length: this.totalPages }, () => ({ brightness: 0, contrast: 0, sharpness: 0, saturation: 0 }));
        }

        if (activeDoc.currentPage !== undefined && activeDoc.currentPage < this.totalPages) {
            this.currentPage = activeDoc.currentPage;
        } else if (this.currentPage >= this.totalPages) {
            this.currentPage = 0;
        }

        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };

        this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
    }

    public async refreshFromActiveDocument(forceFull = false) {
        if (this.isRefreshing) return;
        this.isRefreshing = true;

        try {
            const activeDoc = this.docService.getActiveDocument();
            if (!activeDoc) {
                return;
            }

            this.originalName = activeDoc.originalName;
            this.originalDoc = activeDoc.originalDoc;
            this.wasPasswordProtected = !!activeDoc.wasPasswordProtected;

            const rawImages = (activeDoc.images && activeDoc.images.length > 0)
                ? [...activeDoc.images]
                : (activeDoc.image ? [activeDoc.image] : []);

            if (rawImages.length === 0) {
                return;
            }

            // Check if full-res images, count, or active page thumbnail changed
            let hasChanges = forceFull || (rawImages.length !== this.allFullResData.length) || (this.allPreviewData.length !== rawImages.length) || !this.allPreviewData[this.currentPage];
            if (!hasChanges) {
                for (let i = 0; i < rawImages.length; i++) {
                    if (rawImages[i] !== this.allFullResData[i]) {
                        hasChanges = true;
                        break;
                    }
                }
            }

            // If no image changes, check if currentPage changed in activeDoc
            if (!hasChanges) {
                if (activeDoc.currentPage !== undefined && activeDoc.currentPage < rawImages.length && activeDoc.currentPage !== this.currentPage) {
                    this.currentPage = activeDoc.currentPage;
                    this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
                    await this.loadCurrentPage();
                    this.cdr.detectChanges();
                }
                return;
            }

            // Invalidate filter cache and preview cache for changed pages
            for (let i = 0; i < rawImages.length; i++) {
                if (i >= this.allFullResData.length || rawImages[i] !== this.allFullResData[i]) {
                    for (const f of this.availableFilters) {
                        this.filterCache.delete(this.getFilterCacheKey(i, f.type));
                        this.filterPreviewCache.delete(`${i}_${f.type}`);
                    }
                    if (i < this.allPreviewData.length) {
                        this.allPreviewData[i] = '';
                    }
                }
            }
            this.filterPreviewUrls = {};
            this.currentRenderedFilter = undefined;
            this.currentRenderedPage = undefined;

            // Sync page filters
            if (activeDoc.pageFilters && activeDoc.pageFilters.length === rawImages.length) {
                this.pageFilters = [...activeDoc.pageFilters];
            } else if (this.pageFilters.length !== rawImages.length) {
                const oldFilters = [...this.pageFilters];
                this.pageFilters = new Array(rawImages.length).fill('original');
                for (let i = 0; i < Math.min(oldFilters.length, rawImages.length); i++) {
                    this.pageFilters[i] = oldFilters[i];
                }
            }

            // Sync page adjustments
            if (activeDoc.pageAdjustments && activeDoc.pageAdjustments.length === rawImages.length) {
                this.pageAdjustments = activeDoc.pageAdjustments.map(a => ({ ...a }));
            } else if (this.pageAdjustments.length !== rawImages.length) {
                const oldAdj = [...this.pageAdjustments];
                this.pageAdjustments = Array.from({ length: rawImages.length }, (_, idx) =>
                    oldAdj[idx] ? { ...oldAdj[idx] } : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 }
                );
            }

            // Update current page
            if (activeDoc.currentPage !== undefined && activeDoc.currentPage < rawImages.length) {
                this.currentPage = activeDoc.currentPage;
            } else if (this.currentPage >= rawImages.length) {
                this.currentPage = Math.max(0, rawImages.length - 1);
            }

            this.totalPages = rawImages.length;
            this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };

            this.allFullResData = [...rawImages];
            if (this.allPreviewData.length !== this.totalPages) {
                const oldPreviews = [...this.allPreviewData];
                this.allPreviewData = new Array(this.totalPages).fill('');
                for (let i = 0; i < Math.min(oldPreviews.length, this.totalPages); i++) {
                    this.allPreviewData[i] = oldPreviews[i];
                }
            }

            await this.ensureThumbnailsForWindow(this.currentPage);

            if (this.canvasRef) {
                await this.loadCurrentPage();
            }

            this.loading = false;
            this.syncActiveDocument();
            this.cdr.detectChanges();
            this.scheduleBackgroundThumbnails();
        } finally {
            this.isRefreshing = false;
        }
    }

    private async loadCurrentPage() {
        if (!this.canvasRef || this.currentPage >= this.allFullResData.length) return;

        // Release previous ImageData buffer to keep memory bounded
        this.originalImageData = undefined;

        const pageData = await this.getPageDataUrl(this.currentPage);
        if (!pageData) return;

        const config = this.deviceCapabilityService.getAdaptiveConfig();
        const maxResolution = config.previewResolution;

        const result = await this.docService.loadImageToCanvas(
            this.canvasRef.nativeElement,
            pageData,
            maxResolution
        );
        this.originalImageData = result.original;
        this.updateFilterPreviews();

        // Sync active filter and adjustments with current page
        const targetFilter = this.pageFilters[this.currentPage] || 'original';
        this.activeFilter = targetFilter;
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };

        const hasManual = !isDefaultAdjustments(this.manualAdjustments);

        if (targetFilter === 'original' && !hasManual) {
            this.currentRenderedFilter = 'original';
            this.currentRenderedPage = this.currentPage;
            this.isApplyingFilter = false;
            this.cdr.detectChanges();
            return;
        }

        // Fast path: check LRU cache for already processed filter on this page
        const cached = this.filterCache.get(this.getFilterCacheKey(this.currentPage, targetFilter))
            || this.filterCache.get(`${this.currentPage}_${targetFilter}`);
        if (cached) {
            const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
            if (ctx) {
                ctx.putImageData(cached, 0, 0);
                this.currentRenderedFilter = targetFilter;
                this.currentRenderedPage = this.currentPage;
                this.isApplyingFilter = false;
                this.cdr.detectChanges();
                return;
            }
        }

        // Off-thread processing with non-blocking visual feedback
        this.isApplyingFilter = true;
        this.cdr.detectChanges();

        const seq = ++this.filterSequence;
        const pageIdx = this.currentPage;

        try {
            const filtered = await this.docService.applyFilterOffThread(this.originalImageData, targetFilter, false, {
                thresholdC: this.bwSensitivity,
                brightnessAmount: this.brightnessLevel,
                manualAdjustments: this.manualAdjustments
            });
            if (seq === this.filterSequence && this.canvasRef) {
                const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
                if (ctx) {
                    ctx.putImageData(filtered, 0, 0);
                    this.currentRenderedFilter = targetFilter;
                    this.currentRenderedPage = pageIdx;
                }
                this.filterCache.set(this.getFilterCacheKey(pageIdx, targetFilter), filtered);
            }
        } catch (err) {
            console.error('Error applying filter off-thread on page load:', err);
        } finally {
            if (seq === this.filterSequence) {
                this.isApplyingFilter = false;
                this.cdr.detectChanges();
            }
        }
    }

    public async selectPage(index: number) {
        if (index >= 0 && index < this.totalPages && index !== this.currentPage) {
            this.currentPage = index;
            this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
            this.syncActiveDocument();
            await this.loadCurrentPage();
            await this.ensureThumbnailsForWindow(this.currentPage);
            this.scheduleBackgroundThumbnails();
        }
    }

    public async nextPage() {
        if (this.currentPage < this.totalPages - 1) {
            this.currentPage++;
            this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
            this.syncActiveDocument();
            await this.loadCurrentPage();
            await this.ensureThumbnailsForWindow(this.currentPage);
            this.scheduleBackgroundThumbnails();
        }
    }

    public async prevPage() {
        if (this.currentPage > 0) {
            this.currentPage--;
            this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
            this.syncActiveDocument();
            await this.loadCurrentPage();
            await this.ensureThumbnailsForWindow(this.currentPage);
            this.scheduleBackgroundThumbnails();
        }
    }

    public selectFilter(filter: FilterType) {
        this.activeFilter = filter;
        this.pageFilters[this.currentPage] = filter;
        this.syncActiveDocument();

        // 1. Avoid unnecessary reprocessing if current page already has this filter rendered
        if (this.currentRenderedFilter === filter && this.currentRenderedPage === this.currentPage) {
            return;
        }

        if (!this.canvasRef || !this.originalImageData) return;

        const hasManual = !isDefaultAdjustments(this.manualAdjustments);

        // 2. Original filter: restore original image data immediately in 0ms (if no manual adjustments)
        if (filter === 'original' && !hasManual) {
            const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
            if (ctx) {
                ctx.putImageData(this.originalImageData, 0, 0);
                this.currentRenderedFilter = 'original';
                this.currentRenderedPage = this.currentPage;
                this.isApplyingFilter = false;
                this.updateCurrentPageThumbnail(filter);
                this.cdr.detectChanges();
            }
            return;
        }

        // 3. Fast path: check LRU cache for instant 0ms retrieval
        const cached = this.filterCache.get(this.getFilterCacheKey(this.currentPage, filter))
            || this.filterCache.get(`${this.currentPage}_${filter}`);
        if (cached) {
            const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
            if (ctx) {
                ctx.putImageData(cached, 0, 0);
                this.currentRenderedFilter = filter;
                this.currentRenderedPage = this.currentPage;
                this.isApplyingFilter = false;
                this.updateCurrentPageThumbnail(filter);
                this.cdr.detectChanges();
            }
            return;
        }

        // 4. Show immediate visual feedback
        this.isApplyingFilter = true;
        this.cdr.detectChanges();

        const seq = ++this.filterSequence;
        const pageIdx = this.currentPage;

        this.docService.applyFilterOffThread(this.originalImageData, filter, false, {
            thresholdC: this.bwSensitivity,
            brightnessAmount: this.brightnessLevel,
            manualAdjustments: this.manualAdjustments
        })
            .then(filtered => {
                if (seq !== this.filterSequence || !this.canvasRef) return;
                const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
                if (ctx) {
                    ctx.putImageData(filtered, 0, 0);
                    this.currentRenderedFilter = filter;
                    this.currentRenderedPage = pageIdx;
                    this.updateCurrentPageThumbnail(filter);
                }
                this.filterCache.set(this.getFilterCacheKey(pageIdx, filter), filtered);
            })
            .catch(err => {
                console.error('Error applying filter off-thread:', err);
            })
            .finally(() => {
                if (seq === this.filterSequence) {
                    this.isApplyingFilter = false;
                    this.cdr.detectChanges();
                }
            });
    }

    private updateCurrentPageThumbnail(filter: FilterType): void {
        const pageIdx = this.currentPage;
        if (this.canvasRef?.nativeElement) {
            try {
                const canvas = this.canvasRef.nativeElement;
                const aspect = canvas.width / (canvas.height || 1);
                const thumbCanvas = document.createElement('canvas');
                thumbCanvas.width = 160;
                thumbCanvas.height = Math.max(1, Math.round(160 / aspect));
                const ctx = thumbCanvas.getContext('2d');
                if (ctx) {
                    ctx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
                    this.allPreviewData[pageIdx] = thumbCanvas.toDataURL('image/jpeg', 0.65);
                    releaseCanvas(thumbCanvas);
                    this.cdr.detectChanges();
                    return;
                }
            } catch {
                // Ignore and proceed to off-thread fallback
            }
        }
        if (this.allFullResData[pageIdx]) {
            this.docService.createFilteredThumbnail(
                this.allFullResData[pageIdx],
                filter,
                160,
                0.65,
                {
                    thresholdC: this.bwSensitivity,
                    brightnessAmount: this.brightnessLevel,
                    manualAdjustments: this.manualAdjustments
                }
            ).then(thumb => {
                if (thumb && this.pageFilters[pageIdx] === filter) {
                    this.allPreviewData[pageIdx] = thumb;
                    this.cdr.detectChanges();
                }
            }).catch(() => {});
        }
    }

    public async applyToAllPages(): Promise<void> {
        if (this.totalPages <= 1) return;

        const targetFilter = this.activeFilter;
        const targetAdjustments = { ...this.manualAdjustments };
        const targetOptions = {
            thresholdC: this.bwSensitivity,
            brightnessAmount: this.brightnessLevel,
            manualAdjustments: targetAdjustments
        };

        this.applyAllAbortController = new AbortController();
        const signal = this.applyAllAbortController.signal;

        this.loading = true;
        this.canCancel = true;
        this.loadingMessage = `Applying to page 1 of ${this.totalPages} (0%)...`;
        this.cdr.detectChanges();

        const prevFilters = [...this.pageFilters];
        const prevAdjustments = this.pageAdjustments.map(a => ({ ...a }));
        const prevPreviews = [...this.allPreviewData];

        try {
            for (let i = 0; i < this.totalPages; i++) {
                if (signal.aborted) {
                    throw new Error('Cancelled by user');
                }

                this.pageFilters[i] = targetFilter;
                this.pageAdjustments[i] = { ...targetAdjustments };

                // Clear caches for this page
                for (const f of this.availableFilters) {
                    this.filterCache.delete(this.getFilterCacheKey(i, f.type));
                    this.filterPreviewCache.delete(`${i}_${f.type}`);
                }

                // If this is the currently displayed page, update the canvas
                if (i === this.currentPage && this.canvasRef && this.originalImageData) {
                    if (targetFilter === 'original' && isDefaultAdjustments(targetAdjustments)) {
                        const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
                        if (ctx) ctx.putImageData(this.originalImageData, 0, 0);
                        this.currentRenderedFilter = 'original';
                        this.currentRenderedPage = i;
                    } else {
                        const filtered = await this.docService.applyFilterOffThread(
                            this.originalImageData,
                            targetFilter,
                            false,
                            targetOptions
                        );
                        if (signal.aborted) throw new Error('Cancelled by user');
                        const ctx = this.canvasRef.nativeElement.getContext('2d', { willReadFrequently: true });
                        if (ctx) ctx.putImageData(filtered, 0, 0);
                        this.currentRenderedFilter = targetFilter;
                        this.currentRenderedPage = i;
                        this.filterCache.set(this.getFilterCacheKey(i, targetFilter), filtered);
                    }
                }

                // Generate thumbnail sequentially off-thread using bounded memory
                if (this.allFullResData[i]) {
                    const thumb = await this.docService.createFilteredThumbnail(
                        this.allFullResData[i],
                        targetFilter,
                        160,
                        0.65,
                        targetOptions
                    );
                    if (signal.aborted) throw new Error('Cancelled by user');
                    if (thumb) {
                        this.allPreviewData[i] = thumb;
                    }
                }

                const percent = Math.round(((i + 1) / this.totalPages) * 100);
                this.loadingMessage = `Applying to page ${i + 1} of ${this.totalPages} (${percent}%)...`;
                this.cdr.detectChanges();

                // Yield to event loop to allow cancellation and responsive UI
                await new Promise(r => setTimeout(r, 10));
            }

            this.syncActiveDocument();
        } catch (err: any) {
            if (signal.aborted || err?.message === 'Cancelled by user') {
                this.pageFilters = prevFilters;
                this.pageAdjustments = prevAdjustments;
                this.allPreviewData = prevPreviews;
                this.activeFilter = this.pageFilters[this.currentPage] || 'original';
                this.manualAdjustments = this.pageAdjustments[this.currentPage]
                    ? { ...this.pageAdjustments[this.currentPage] }
                    : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
                this.syncActiveDocument();
                await this.loadCurrentPage();
            } else {
                console.error('Error applying settings to all pages:', err);
                this.pageFilters = prevFilters;
                this.pageAdjustments = prevAdjustments;
                this.allPreviewData = prevPreviews;
                this.activeFilter = this.pageFilters[this.currentPage] || 'original';
                this.manualAdjustments = this.pageAdjustments[this.currentPage]
                    ? { ...this.pageAdjustments[this.currentPage] }
                    : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
                this.syncActiveDocument();
                await this.loadCurrentPage();

                const alert = await this.alertCtrl.create({
                    header: 'Error',
                    message: 'Failed to apply settings to all pages. Original pages were preserved.',
                    buttons: ['OK']
                });
                await alert.present();
            }
        } finally {
            this.loading = false;
            this.canCancel = false;
            this.applyAllAbortController = null;
            this.cdr.detectChanges();
        }
    }

    public async applyFilterToAll(): Promise<void> {
        await this.applyToAllPages();
    }

    public reorderPage(fromIndex: number, toIndex: number) {
        if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= this.totalPages || toIndex >= this.totalPages) {
            return;
        }

        const isCurrentPage = this.currentPage === fromIndex;

        const [movedFull] = this.allFullResData.splice(fromIndex, 1);
        this.allFullResData.splice(toIndex, 0, movedFull);

        const [movedPrev] = this.allPreviewData.splice(fromIndex, 1);
        this.allPreviewData.splice(toIndex, 0, movedPrev);

        const [movedFilter] = this.pageFilters.splice(fromIndex, 1);
        this.pageFilters.splice(toIndex, 0, movedFilter);

        const [movedAdj] = this.pageAdjustments.splice(fromIndex, 1);
        this.pageAdjustments.splice(toIndex, 0, movedAdj || { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 });

        if (isCurrentPage) {
            this.currentPage = toIndex;
        } else if (fromIndex < this.currentPage && toIndex >= this.currentPage) {
            this.currentPage--;
        } else if (fromIndex > this.currentPage && toIndex <= this.currentPage) {
            this.currentPage++;
        }

        this.activeFilter = this.pageFilters[this.currentPage] || 'original';
        this.manualAdjustments = this.pageAdjustments[this.currentPage]
            ? { ...this.pageAdjustments[this.currentPage] }
            : { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };
        this.filterCache.clear();
        this.filterPreviewCache.clear();
        this.filterPreviewUrls = {};
        this.currentRenderedFilter = undefined;
        this.currentRenderedPage = undefined;
        this.syncActiveDocument();
        this.loadCurrentPage();
        this.cdr.detectChanges();
    }

    public onDragStart(event: DragEvent, index: number) {
        this.draggedIndex = index;
        if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', index.toString());
        }
    }

    public onDragOver(event: DragEvent, index: number) {
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'move';
        }
        this.dragOverIndex = index;
    }

    public onDragEnter(event: DragEvent, index: number) {
        event.preventDefault();
        this.dragOverIndex = index;
    }

    public onDragLeave(_event: DragEvent, index: number) {
        if (this.dragOverIndex === index) {
            this.dragOverIndex = null;
        }
    }

    public onDrop(event: DragEvent, toIndex: number) {
        event.preventDefault();
        const fromIndex = this.draggedIndex !== null ? this.draggedIndex : (event.dataTransfer ? parseInt(event.dataTransfer.getData('text/plain'), 10) : null);
        if (fromIndex !== null && !isNaN(fromIndex) && fromIndex !== toIndex) {
            this.reorderPage(fromIndex, toIndex);
        }
        this.draggedIndex = null;
        this.dragOverIndex = null;
    }

    public onDragEnd() {
        this.draggedIndex = null;
        this.dragOverIndex = null;
    }

    public onTouchStart(_event: TouchEvent, index: number) {
        this.touchStartIndex = index;
        this.touchTargetIndex = index;
        this.touchMoved = false;
    }

    public onTouchMove(event: TouchEvent) {
        if (this.touchStartIndex === null) return;
        this.touchMoved = true;
        this.draggedIndex = this.touchStartIndex;

        const touch = event.touches[0];
        const elem = document.elementFromPoint(touch.clientX, touch.clientY);
        if (elem) {
            const card = elem.closest('.thumb-card') as HTMLElement;
            if (card && card.dataset['index'] !== undefined) {
                const targetIdx = parseInt(card.dataset['index'], 10);
                if (!isNaN(targetIdx)) {
                    this.touchTargetIndex = targetIdx;
                    this.dragOverIndex = targetIdx;
                }
            }
        }
    }

    public onTouchEnd() {
        if (this.touchMoved && this.touchStartIndex !== null && this.touchTargetIndex !== null && this.touchStartIndex !== this.touchTargetIndex) {
            this.reorderPage(this.touchStartIndex, this.touchTargetIndex);
        }
        this.touchStartIndex = null;
        this.touchTargetIndex = null;
        this.touchMoved = false;
        this.draggedIndex = null;
        this.dragOverIndex = null;
    }

    public movePageLeft() {
        if (this.currentPage > 0) {
            this.reorderPage(this.currentPage, this.currentPage - 1);
        }
    }

    public movePageRight() {
        if (this.currentPage < this.totalPages - 1) {
            this.reorderPage(this.currentPage, this.currentPage + 1);
        }
    }

    public async deleteCurrentPage() {
        if (this.totalPages <= 1) {
            const alert = await this.alertCtrl.create({
                header: 'Delete Page?',
                message: 'This is the only page in the document. Deleting it will discard this document.',
                buttons: [
                    { text: 'Cancel', role: 'cancel' },
                    {
                        text: 'Discard',
                        role: 'destructive',
                        handler: () => {
                            this.cancel();
                        }
                    }
                ]
            });
            await alert.present();
            return;
        }

        const alert = await this.alertCtrl.create({
            header: 'Delete Page?',
            message: `Are you sure you want to remove Page ${this.currentPage + 1}?`,
            buttons: [
                { text: 'Cancel', role: 'cancel' },
                {
                    text: 'Delete',
                    role: 'destructive',
                    handler: async () => {
                        this.allFullResData.splice(this.currentPage, 1);
                        this.allPreviewData.splice(this.currentPage, 1);
                        this.pageFilters.splice(this.currentPage, 1);
                        this.pageAdjustments.splice(this.currentPage, 1);
                        this.filterCache.clear();
                        this.filterPreviewCache.clear();
                        this.filterPreviewUrls = {};
                        this.currentRenderedFilter = undefined;
                        this.currentRenderedPage = undefined;

                        this.totalPages = this.allFullResData.length;
                        if (this.currentPage >= this.totalPages) {
                            this.currentPage = this.totalPages - 1;
                        }

                        this.syncActiveDocument();
                        await this.loadCurrentPage();
                    }
                }
            ]
        });
        await alert.present();
    }

    public async cropCurrentPage() {
        if (!this.allFullResData[this.currentPage]) return;

        this.filterCache.clear();
        this.filterPreviewCache.clear();
        this.filterPreviewUrls = {};
        this.currentRenderedFilter = undefined;
        this.currentRenderedPage = undefined;
        this.syncActiveDocument();

        const loading = await this.loadingCtrlCreate('Detecting document edges...');
        await loading.present();

        const currentImage = await this.getPageDataUrl(this.currentPage);
        const corners = await this.docService.detectDocumentEdges(currentImage);
        await loading.dismiss();

        this.docService.setEdgeDetectionState({
            imageData: currentImage,
            detectedCorners: corners || undefined,
            pageIndex: this.currentPage,
            originalName: this.originalName
        });

        this.router.navigate(['/edge-adjust']);
    }

    public async addPage() {
        const actionSheet = await this.actionSheetCtrl.create({
            header: 'Add Page',
            buttons: [
                {
                    text: 'Scan with Camera',
                    icon: 'camera-outline',
                    handler: () => {
                        this.addPageFromCamera();
                    }
                },
                {
                    text: 'Import from Gallery / Files',
                    icon: 'images-outline',
                    handler: () => {
                        this.addPageFromGallery();
                    }
                },
                {
                    text: 'Cancel',
                    role: 'cancel'
                }
            ]
        });
        await actionSheet.present();
    }

    private async addPageFromCamera() {
        if (this.platform.is('hybrid')) {
            try {
                const photo = await this.docService.takePhoto();
                if (photo.dataUrl) {
                    this.syncActiveDocument();

                    const loading = await this.loadingCtrlCreate('Detecting edges...');
                    await loading.present();
                    const corners = await this.docService.detectDocumentEdges(photo.dataUrl);
                    await loading.dismiss();

                    this.docService.setEdgeDetectionState({
                        imageData: photo.dataUrl,
                        detectedCorners: corners || undefined,
                        returnToEditor: true,
                        originalName: this.originalName
                    });

                    this.router.navigate(['/edge-adjust']);
                }
            } catch (e) {
                console.log('User cancelled camera capture', e);
            }
        } else {
            this.addPageInput.nativeElement.click();
        }
    }

    private async addPageFromGallery() {
        if (this.platform.is('hybrid')) {
            try {
                const result = await this.docService.pickImages();
                if (result && result.photos && result.photos.length > 0) {
                    const loading = await this.loadingCtrlCreate(`Adding ${result.photos.length} image(s)...`);
                    await loading.present();

                    for (const photo of result.photos) {
                        const dataUrl = await this.docService.readGalleryPhotoAsDataUrl(photo);
                        await this.appendNewPage(dataUrl);
                    }

                    await loading.dismiss();
                    await this.loadCurrentPage();
                }
            } catch (e) {
                console.error('Error picking gallery images', e);
            }
        } else {
            this.addPageInput.nativeElement.click();
        }
    }

    public async onAddPageFilesSelected(event: Event) {
        const input = event.target as HTMLInputElement;
        if (!input.files || input.files.length === 0) return;

        const files = Array.from(input.files);
        const imageFiles = files.filter(f => f.type.startsWith('image/'));

        if (imageFiles.length > 0) {
            const loading = await this.loadingCtrlCreate(`Adding ${imageFiles.length} page(s)...`);
            await loading.present();

            for (const file of imageFiles) {
                const dataUrl = await this.docService.fileToDataUrl(file);
                await this.appendNewPage(dataUrl);
            }

            await loading.dismiss();
            await this.loadCurrentPage();
        }

        input.value = '';
    }

    private async appendNewPage(imageData: string) {
        this.allFullResData.push(imageData);

        const thumb = await this.docService.createThumbnail(imageData, 200, 0.70);
        this.allPreviewData.push(thumb);

        this.pageFilters.push('original');
        this.pageAdjustments.push({ brightness: 0, contrast: 0, sharpness: 0, saturation: 0 });
        this.totalPages = this.allFullResData.length;
        this.currentPage = this.totalPages - 1;
        this.manualAdjustments = { brightness: 0, contrast: 0, sharpness: 0, saturation: 0 };

        this.syncActiveDocument();
    }

    private syncActiveDocument() {
        this.docService.setActiveDocument({
            images: [...this.allFullResData],
            image: this.allFullResData[0],
            originalName: this.originalName,
            originalDoc: this.originalDoc,
            pageFilters: [...this.pageFilters],
            pageAdjustments: [...this.pageAdjustments],
            manualAdjustments: { ...this.manualAdjustments },
            filterOptions: {
                thresholdC: this.bwSensitivity,
                brightnessAmount: this.brightnessLevel,
                manualAdjustments: { ...this.manualAdjustments }
            },
            currentPage: this.currentPage,
            wasPasswordProtected: this.wasPasswordProtected
        });
    }

    public cancelExport() {
        if (this.exportAbortController) {
            this.exportAbortController.abort();
        }
        if (this.applyAllAbortController) {
            this.applyAllAbortController.abort();
        }
    }

    cancel() {
        if (this.exportAbortController) {
            this.exportAbortController.abort();
        }
        if (this.applyAllAbortController) {
            this.applyAllAbortController.abort();
        }
        this.docService.cleanupTempFiles();
        this.docService.clearActiveDocument();
        this.router.navigate(['/home'], { replaceUrl: true });
    }

    private async confirmUnprotectedPdfSave(): Promise<boolean> {
        return new Promise<boolean>(async (resolve) => {
            const alert = await this.alertCtrl.create({
                header: 'Unprotected PDF Export',
                message: 'This document was unlocked from a password-protected PDF. The exported PDF cannot retain the original password protection and will be saved as an unprotected document. Do you wish to continue?',
                buttons: [
                    {
                        text: 'Cancel',
                        role: 'cancel',
                        handler: () => resolve(false)
                    },
                    {
                        text: 'Save Unprotected',
                        role: 'confirm',
                        handler: () => resolve(true)
                    }
                ]
            });
            await alert.present();
        });
    }

    async save() {
        if (!this.allFullResData.length || !this.canvasRef) return;
        const tSaveStart = performance.now();

        const activeDoc = this.docService.getActiveDocument();
        const wasProtected = this.wasPasswordProtected || !!activeDoc?.wasPasswordProtected || !!this.originalDoc?.wasPasswordProtected;

        if (wasProtected) {
            const proceed = await this.confirmUnprotectedPdfSave();
            if (!proceed) {
                return;
            }
        }

        const isExisting = !!(activeDoc && activeDoc.originalDoc);
        const docName = activeDoc?.originalDoc?.name || this.originalName || 'Document';
        this.docService.startSaveMetrics(docName, isExisting);

        // Pause background thumbnail generation during export to avoid competing for worker/main-thread
        this.thumbnailQueueEpoch++;
        this.isGeneratingThumbnails = true;

        this.loading = true;
        this.canCancel = true;
        this.loadingMessage = 'Saving document...';
        this.exportAbortController = new AbortController();

        let lastProgressUiTime = 0;
        this.docService.setExportProgressCallback((progress) => {
            this.loadingMessage = `Processing page ${progress.page} of ${progress.total} (${progress.percentage}%)...`;
            const now = performance.now();
            if (progress.percentage === 100 || progress.page === 1 || now - lastProgressUiTime >= 50) {
                lastProgressUiTime = now;
                this.cdr.detectChanges();
            }
        });
        this.docService.setExportAbortSignal(this.exportAbortController.signal);

        if (activeDoc) {
            activeDoc.pageFilters = [...this.pageFilters];
            activeDoc.pageAdjustments = [...this.pageAdjustments];
            activeDoc.manualAdjustments = { ...this.manualAdjustments };
            activeDoc.filterOptions = {
                thresholdC: this.bwSensitivity,
                brightnessAmount: this.brightnessLevel,
                manualAdjustments: { ...this.manualAdjustments }
            };
        }

        try {
            const tThumbStart = performance.now();
            const canvas = this.canvasRef.nativeElement;
            const thumbnail = canvas.toDataURL('image/jpeg', 0.4);
            if (this.docService.currentSaveMetrics) {
                this.docService.currentSaveMetrics.thumbnailCaptureMs = performance.now() - tThumbStart;
            }

            if (activeDoc && activeDoc.originalDoc) {
                let finalImageOrPdf = this.allFullResData[0];
                const isMultiPage = this.allFullResData.length > 1;
                const newType = (activeDoc.originalDoc.type === 'pdf' || isMultiPage) ? 'pdf' : 'image';

                if (newType === 'pdf') {
                    let lastExportUiTime = 0;
                    const pdfBlob = await this.docService.exportAsPDF(this.allFullResData, activeDoc.originalDoc.name, {
                        abortSignal: this.exportAbortController.signal,
                        onProgress: (p) => {
                            this.loadingMessage = `Processing page ${p.page} of ${p.total} (${p.percentage}%)...`;
                            const now = performance.now();
                            if (p.percentage === 100 || p.page === 1 || now - lastExportUiTime >= 50) {
                                lastExportUiTime = now;
                                this.cdr.detectChanges();
                            }
                        },
                        pageFilters: this.pageFilters,
                        pageAdjustments: this.pageAdjustments,
                        filterOptions: {
                            thresholdC: this.bwSensitivity,
                            brightnessAmount: this.brightnessLevel,
                            manualAdjustments: { ...this.manualAdjustments }
                        }
                    });
                    const timestamp = new Date().getTime();
                    const fileName = `doc_${timestamp}_${Math.floor(Math.random() * 1000)}.pdf`;
                    await this.docService.saveBinaryFile(fileName, pdfBlob);
                    finalImageOrPdf = fileName;
                } else {
                    const filter = this.pageFilters[0] || 'original';
                    if (filter !== 'original' || !isDefaultAdjustments(this.manualAdjustments)) {
                        const bytes = await this.docService.renderAndFilterImagePage(this.allFullResData[0], filter, undefined, false, {
                            thresholdC: this.bwSensitivity,
                            brightnessAmount: this.brightnessLevel,
                            manualAdjustments: this.manualAdjustments
                        });
                        finalImageOrPdf = bytes ? this.docService.uint8ArrayToDataUrl(bytes) : await this.getPageDataUrl(0);
                    } else {
                        finalImageOrPdf = await this.getPageDataUrl(0);
                    }
                }

                await this.docService.updateDocument(activeDoc.originalDoc, finalImageOrPdf, thumbnail, newType);
            } else {
                // New document
                const now = new Date();
                let name = this.originalName;
                if (!name) {
                    name = `Scan_${now.getFullYear()}${(now.getMonth() + 1).toString().padStart(2, '0')}${now.getDate().toString().padStart(2, '0')}_${now.getHours().toString().padStart(2, '0')}${now.getMinutes().toString().padStart(2, '0')}${now.getSeconds().toString().padStart(2, '0')}`;
                }

                // If multiple pages, always save as PDF
                const format = this.allFullResData.length > 1 ? 'pdf' : 'image';

                await this.docService.saveProcessedDocument(
                    this.allFullResData,
                    name,
                    format,
                    thumbnail
                );
            }

            this.loading = false;
            this.canCancel = false;
            if (this.docService.currentSaveMetrics) {
                this.docService.currentSaveMetrics.totalSaveMs = performance.now() - tSaveStart;
                this.docService.currentSaveMetrics.pageCount = this.totalPages;
                this.docService.finalizeAndLogSaveMetrics();
            }
            this.docService.clearActiveDocument();
            this.router.navigate(['/home'], { replaceUrl: true });
        } catch (e: any) {
            this.loading = false;
            this.canCancel = false;
            this.cdr.detectChanges();

            if (e?.name === 'AbortError') {
                console.log('Export cancelled by user');
            } else {
                const msg = e?.message || 'Failed to save document.';
                const alert = await this.alertCtrl.create({
                    header: 'Save Error',
                    message: msg,
                    buttons: ['OK']
                });
                await alert.present();
            }
        } finally {
            this.isGeneratingThumbnails = false;
            this.docService.setExportProgressCallback(null);
            this.docService.setExportAbortSignal(null);
        }
    }

    private blobToBase64(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    private async loadingCtrlCreate(message: string) {
        return await this.loadingCtrl.create({ message, spinner: 'crescent' });
    }
}
