import { Component, ViewChild, ElementRef, OnInit, AfterViewInit, HostListener, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonButton, IonIcon, LoadingController, AlertController, Platform, ViewWillEnter } from '@ionic/angular/standalone';
import { Router } from '@angular/router';
import { addIcons } from 'ionicons';
import { closeOutline, checkmarkOutline, cameraOutline, addCircleOutline, refreshOutline } from 'ionicons/icons';
import { DocumentProcessingService } from '../../services/doc-processing.service';

@Component({
    selector: 'app-edge-adjust',
    templateUrl: './edge-adjust.component.html',
    styleUrls: ['./edge-adjust.component.scss'],
    standalone: true,
    imports: [CommonModule, IonButton, IonIcon]
})
export class EdgeAdjustComponent implements OnInit, AfterViewInit, ViewWillEnter {

    @ViewChild('canvas', { static: false })
    canvasRef!: ElementRef<HTMLCanvasElement>;

    @ViewChild('canvasContainer', { static: false })
    canvasContainerRef!: ElementRef<HTMLDivElement>;

    @ViewChild('pageFileInput', { static: false })
    pageFileInput!: ElementRef<HTMLInputElement>;

    // Corners stored in original image pixel space [0..img.width, 0..img.height]
    public corners: Array<{ x: number; y: number }> = [];
    public draggingIndex: number | null = null;
    public imageLoaded = false;
    public sessionPages: string[] = [];
    public pageIndex?: number;
    public isMultiScan = false;
    public returnToEditor = false;
    public pageTitle = 'Adjust Corners';
    public processing = false;

    // Zoom & Pan state
    public zoomLevel = 1.0;
    public panX = 0;
    public panY = 0;
    private baseScale = 1.0;
    private containerWidth = 0;
    private containerHeight = 0;

    private isPanning = false;
    private isPinching = false;
    private startPinchDistance = 0;
    private startPinchZoom = 1.0;
    private pinchMidpoint = { x: 0, y: 0 };
    private lastTouchPos: { x: number; y: number } | null = null;
    private lastTapTime = 0;

    private img!: HTMLImageElement;
    private imageData!: string;
    public detectedCorners?: Array<{ x: number; y: number }>;
    private originalName?: string;

    private docService = inject(DocumentProcessingService);
    private router = inject(Router);
    private loadingCtrl = inject(LoadingController);
    private alertCtrl = inject(AlertController);
    private platform = inject(Platform);

    constructor() {
        addIcons({ closeOutline, checkmarkOutline, cameraOutline, addCircleOutline, refreshOutline });
    }

    ngOnInit() {
        this.loadStateAndInit();
    }

    ionViewWillEnter() {
        this.loadStateAndInit();
        if (this.canvasRef && this.imageData) {
            this.loadImage();
        }
    }

    ngAfterViewInit() {
        const state = this.docService.getEdgeDetectionState();
        if (!state || !state.imageData) {
            console.error('No image data found for edge adjustment');
            this.cancel();
            return;
        }

        this.loadStateAndInit();

        setTimeout(() => {
            this.loadImage();
        }, 100);
    }

    @HostListener('window:resize')
    onResize() {
        if (this.imageLoaded && this.img) {
            this.updateDimensions();
            this.clampPan();
            this.drawCanvas();
        }
    }

    private loadStateAndInit() {
        const state = this.docService.getEdgeDetectionState();
        if (state && state.imageData) {
            this.imageData = state.imageData;
            this.detectedCorners = state.detectedCorners;
            this.originalName = state.originalName;
            this.sessionPages = state.sessionPages ? [...state.sessionPages] : [];
            this.pageIndex = state.pageIndex;
            this.isMultiScan = !!state.isMultiScan;
            this.returnToEditor = !!state.returnToEditor;
            this.updateTitle();
        }
    }

    private updateTitle() {
        if (this.pageIndex !== undefined) {
            this.pageTitle = `Crop Page ${this.pageIndex + 1}`;
        } else if (this.sessionPages.length > 0) {
            this.pageTitle = `Page ${this.sessionPages.length + 1} (${this.sessionPages.length} scanned)`;
        } else if (this.isMultiScan) {
            this.pageTitle = 'Scan Document - Page 1';
        } else {
            this.pageTitle = 'Adjust Corners';
        }
    }

    private updateDimensions() {
        if (!this.canvasRef || !this.img) return;
        const container = this.canvasContainerRef?.nativeElement || this.canvasRef.nativeElement.parentElement;
        const rect = container?.getBoundingClientRect();

        this.containerWidth = Math.max(100, Math.floor(rect?.width || window.innerWidth));
        this.containerHeight = Math.max(100, Math.floor(rect?.height || (window.innerHeight - 150)));

        // Maximize usable preview area with minimal 14px margin so corner handles fit at 1x
        const margin = 14;
        const availW = Math.max(10, this.containerWidth - margin * 2);
        const availH = Math.max(10, this.containerHeight - margin * 2);

        const imgW = this.img.naturalWidth || this.img.width || 1;
        const imgH = this.img.naturalHeight || this.img.height || 1;

        // Scale to fit available space while preserving original aspect ratio
        this.baseScale = Math.min(availW / imgW, availH / imgH);

        const canvas = this.canvasRef.nativeElement;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.round(this.containerWidth * dpr);
        canvas.height = Math.round(this.containerHeight * dpr);
        canvas.style.width = `${this.containerWidth}px`;
        canvas.style.height = `${this.containerHeight}px`;
    }

    private loadImage() {
        if (!this.canvasRef || !this.imageData) {
            return;
        }

        this.img = new Image();
        this.img.crossOrigin = 'anonymous';

        this.img.onload = () => {
            this.updateDimensions();
            const imgW = this.img.naturalWidth || this.img.width;
            const imgH = this.img.naturalHeight || this.img.height;

            if (this.detectedCorners && this.detectedCorners.length === 4) {
                // Detected corners are in original image coordinates
                this.corners = this.detectedCorners.map(c => ({
                    x: Math.max(0, Math.min(imgW, c.x)),
                    y: Math.max(0, Math.min(imgH, c.y))
                }));
            } else {
                // Default corners: full image with a small 4% inset
                const insetX = imgW * 0.04;
                const insetY = imgH * 0.04;
                this.corners = [
                    { x: insetX, y: insetY },
                    { x: imgW - insetX, y: insetY },
                    { x: imgW - insetX, y: imgH - insetY },
                    { x: insetX, y: imgH - insetY }
                ];
            }

            this.zoomLevel = 1.0;
            this.panX = 0;
            this.panY = 0;
            this.imageLoaded = true;
            this.drawCanvas();
        };

        this.img.onerror = (error) => {
            console.error('Failed to load image:', error);
            this.cancel();
        };

        this.img.src = this.imageData;
    }

    public imageToScreen(corner: { x: number; y: number }): { x: number; y: number } {
        const currentScale = this.baseScale * this.zoomLevel;
        const originX = (this.containerWidth - this.img.width * currentScale) / 2 + this.panX;
        const originY = (this.containerHeight - this.img.height * currentScale) / 2 + this.panY;
        return {
            x: originX + corner.x * currentScale,
            y: originY + corner.y * currentScale
        };
    }

    public screenToImage(pt: { x: number; y: number }): { x: number; y: number } {
        const currentScale = this.baseScale * this.zoomLevel;
        const originX = (this.containerWidth - this.img.width * currentScale) / 2 + this.panX;
        const originY = (this.containerHeight - this.img.height * currentScale) / 2 + this.panY;
        return {
            x: (pt.x - originX) / currentScale,
            y: (pt.y - originY) / currentScale
        };
    }

    private clampPan() {
        if (this.zoomLevel <= 1.001) {
            this.panX = 0;
            this.panY = 0;
            return;
        }

        const currentScale = this.baseScale * this.zoomLevel;
        const scaledW = this.img.width * currentScale;
        const scaledH = this.img.height * currentScale;

        // Allow panning so any corner or edge can be centered
        const maxPanX = Math.max(0, (scaledW - this.containerWidth) / 2 + this.containerWidth * 0.35);
        const maxPanY = Math.max(0, (scaledH - this.containerHeight) / 2 + this.containerHeight * 0.35);

        this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
        this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
    }

    private drawCanvas() {
        const canvas = this.canvasRef?.nativeElement;
        if (!canvas || !this.img || !this.imageLoaded) return;

        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // Fill background
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, this.containerWidth, this.containerHeight);

        const currentScale = this.baseScale * this.zoomLevel;
        const originX = (this.containerWidth - this.img.width * currentScale) / 2 + this.panX;
        const originY = (this.containerHeight - this.img.height * currentScale) / 2 + this.panY;
        const drawW = this.img.width * currentScale;
        const drawH = this.img.height * currentScale;

        // Draw base image
        ctx.drawImage(this.img, originX, originY, drawW, drawH);

        // Draw semi-transparent dark shade over the image
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.fillRect(originX, originY, drawW, drawH);

        if (this.corners.length === 4) {
            const s0 = this.imageToScreen(this.corners[0]);
            const s1 = this.imageToScreen(this.corners[1]);
            const s2 = this.imageToScreen(this.corners[2]);
            const s3 = this.imageToScreen(this.corners[3]);

            // Reveal unshaded document inside polygon
            ctx.save();
            ctx.beginPath();
            ctx.moveTo(s0.x, s0.y);
            ctx.lineTo(s1.x, s1.y);
            ctx.lineTo(s2.x, s2.y);
            ctx.lineTo(s3.x, s3.y);
            ctx.closePath();
            ctx.clip();
            ctx.drawImage(this.img, originX, originY, drawW, drawH);
            ctx.restore();

            // Draw polygon boundary line
            ctx.save();
            ctx.strokeStyle = '#4285F4';
            ctx.lineWidth = 3;
            ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
            ctx.shadowBlur = 4;
            ctx.beginPath();
            ctx.moveTo(s0.x, s0.y);
            ctx.lineTo(s1.x, s1.y);
            ctx.lineTo(s2.x, s2.y);
            ctx.lineTo(s3.x, s3.y);
            ctx.closePath();
            ctx.stroke();
            ctx.restore();

            // Draw corner handles
            const screenCorners = [s0, s1, s2, s3];
            screenCorners.forEach((pt, index) => {
                const isDragging = index === this.draggingIndex;
                const outerRadius = isDragging ? 22 : 18;
                const innerRadius = isDragging ? 17 : 14;

                ctx.save();
                // Outer ring drop shadow
                ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
                ctx.shadowBlur = isDragging ? 10 : 6;
                ctx.shadowOffsetY = 2;

                // Outer white circle
                ctx.fillStyle = '#ffffff';
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, outerRadius, 0, 2 * Math.PI);
                ctx.fill();
                ctx.restore();

                // Inner blue circle
                ctx.fillStyle = isDragging ? '#1a73e8' : '#4285F4';
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, innerRadius, 0, 2 * Math.PI);
                ctx.fill();

                // Center white pin dot
                ctx.fillStyle = '#ffffff';
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, 3, 0, 2 * Math.PI);
                ctx.fill();

                if (isDragging) {
                    // Micro-alignment crosshair when dragging
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.moveTo(pt.x - 7, pt.y);
                    ctx.lineTo(pt.x - 4, pt.y);
                    ctx.moveTo(pt.x + 4, pt.y);
                    ctx.lineTo(pt.x + 7, pt.y);
                    ctx.moveTo(pt.x, pt.y - 7);
                    ctx.lineTo(pt.x, pt.y - 4);
                    ctx.moveTo(pt.x, pt.y + 4);
                    ctx.lineTo(pt.x, pt.y + 7);
                    ctx.stroke();
                }
            });
        }

        ctx.restore();
    }

    onTouchStart(event: TouchEvent) {
        event.preventDefault();
        event.stopPropagation();

        if (event.touches.length === 2) {
            // Pinch-to-zoom start
            this.isPinching = true;
            this.isPanning = false;
            this.draggingIndex = null;
            this.startPinchDistance = Math.hypot(
                event.touches[0].clientX - event.touches[1].clientX,
                event.touches[0].clientY - event.touches[1].clientY
            );
            this.startPinchZoom = this.zoomLevel;
            const rect = this.canvasRef.nativeElement.getBoundingClientRect();
            this.pinchMidpoint = {
                x: (event.touches[0].clientX + event.touches[1].clientX) / 2 - rect.left,
                y: (event.touches[0].clientY + event.touches[1].clientY) / 2 - rect.top
            };
            return;
        }

        if (event.touches.length === 1) {
            this.isPinching = false;
            const touch = event.touches[0];
            const rect = this.canvasRef.nativeElement.getBoundingClientRect();
            const screenX = touch.clientX - rect.left;
            const screenY = touch.clientY - rect.top;

            // Check double-tap
            const now = Date.now();
            if (now - this.lastTapTime < 300) {
                this.handleDoubleTap(screenX, screenY);
                this.lastTapTime = 0;
                return;
            }
            this.lastTapTime = now;

            // Check if touching any corner (generous 48px hit target)
            const hitTargetRadius = 48;
            let closestIndex = -1;
            let minDistance = hitTargetRadius;

            for (let i = 0; i < this.corners.length; i++) {
                const screenPt = this.imageToScreen(this.corners[i]);
                const dist = Math.hypot(screenX - screenPt.x, screenY - screenPt.y);
                if (dist < minDistance) {
                    minDistance = dist;
                    closestIndex = i;
                }
            }

            if (closestIndex !== -1) {
                this.draggingIndex = closestIndex;
                this.isPanning = false;
                this.drawCanvas();
            } else if (this.zoomLevel > 1.05) {
                // If touching canvas background when zoomed in, initiate pan
                this.isPanning = true;
                this.lastTouchPos = { x: touch.clientX, y: touch.clientY };
            }
        }
    }

    onTouchMove(event: TouchEvent) {
        event.preventDefault();
        event.stopPropagation();

        if (event.touches.length === 2 && this.isPinching) {
            const currentDist = Math.hypot(
                event.touches[0].clientX - event.touches[1].clientX,
                event.touches[0].clientY - event.touches[1].clientY
            );
            if (this.startPinchDistance > 0) {
                const factor = currentDist / this.startPinchDistance;
                const newZoom = Math.max(1.0, Math.min(5.0, this.startPinchZoom * factor));
                this.applyZoom(newZoom, this.pinchMidpoint.x, this.pinchMidpoint.y);
                this.drawCanvas();
            }
            return;
        }

        if (event.touches.length === 1) {
            const touch = event.touches[0];
            const rect = this.canvasRef.nativeElement.getBoundingClientRect();
            const screenX = touch.clientX - rect.left;
            const screenY = touch.clientY - rect.top;

            if (this.draggingIndex !== null) {
                const imgPt = this.screenToImage({ x: screenX, y: screenY });
                const imgW = this.img.naturalWidth || this.img.width;
                const imgH = this.img.naturalHeight || this.img.height;

                this.corners[this.draggingIndex] = {
                    x: Math.max(0, Math.min(imgW, imgPt.x)),
                    y: Math.max(0, Math.min(imgH, imgPt.y))
                };
                this.drawCanvas();
            } else if (this.isPanning && this.lastTouchPos) {
                const dx = touch.clientX - this.lastTouchPos.x;
                const dy = touch.clientY - this.lastTouchPos.y;
                this.lastTouchPos = { x: touch.clientX, y: touch.clientY };
                this.panX += dx;
                this.panY += dy;
                this.clampPan();
                this.drawCanvas();
            }
        }
    }

    onTouchEnd(event?: TouchEvent) {
        if (!event || !event.touches || event.touches.length === 0) {
            this.draggingIndex = null;
            this.isPanning = false;
            this.isPinching = false;
            this.lastTouchPos = null;
            this.drawCanvas();
        } else if (event.touches.length === 1 && this.isPinching) {
            this.isPinching = false;
            this.lastTouchPos = { x: event.touches[0].clientX, y: event.touches[0].clientY };
            this.isPanning = this.zoomLevel > 1.05;
        }
    }

    onMouseDown(event: MouseEvent) {
        event.preventDefault();
        event.stopPropagation();

        const rect = this.canvasRef.nativeElement.getBoundingClientRect();
        const screenX = event.clientX - rect.left;
        const screenY = event.clientY - rect.top;

        const hitTargetRadius = 48;
        let closestIndex = -1;
        let minDistance = hitTargetRadius;

        for (let i = 0; i < this.corners.length; i++) {
            const screenPt = this.imageToScreen(this.corners[i]);
            const dist = Math.hypot(screenX - screenPt.x, screenY - screenPt.y);
            if (dist < minDistance) {
                minDistance = dist;
                closestIndex = i;
            }
        }

        if (closestIndex !== -1) {
            this.draggingIndex = closestIndex;
            this.isPanning = false;
            this.drawCanvas();
        } else if (this.zoomLevel > 1.05) {
            this.isPanning = true;
            this.lastTouchPos = { x: event.clientX, y: event.clientY };
        }
    }

    onMouseMove(event: MouseEvent) {
        if (this.draggingIndex !== null) {
            event.preventDefault();
            event.stopPropagation();
            const rect = this.canvasRef.nativeElement.getBoundingClientRect();
            const screenX = event.clientX - rect.left;
            const screenY = event.clientY - rect.top;

            const imgPt = this.screenToImage({ x: screenX, y: screenY });
            const imgW = this.img.naturalWidth || this.img.width;
            const imgH = this.img.naturalHeight || this.img.height;

            this.corners[this.draggingIndex] = {
                x: Math.max(0, Math.min(imgW, imgPt.x)),
                y: Math.max(0, Math.min(imgH, imgPt.y))
            };
            this.drawCanvas();
        } else if (this.isPanning && this.lastTouchPos) {
            event.preventDefault();
            event.stopPropagation();
            const dx = event.clientX - this.lastTouchPos.x;
            const dy = event.clientY - this.lastTouchPos.y;
            this.lastTouchPos = { x: event.clientX, y: event.clientY };
            this.panX += dx;
            this.panY += dy;
            this.clampPan();
            this.drawCanvas();
        }
    }

    onMouseUp() {
        this.draggingIndex = null;
        this.isPanning = false;
        this.lastTouchPos = null;
        this.drawCanvas();
    }

    onWheel(event: WheelEvent) {
        event.preventDefault();
        event.stopPropagation();

        const rect = this.canvasRef.nativeElement.getBoundingClientRect();
        const pointerX = event.clientX - rect.left;
        const pointerY = event.clientY - rect.top;

        const zoomDelta = event.deltaY < 0 ? 1.15 : 0.85;
        const targetZoom = Math.max(1.0, Math.min(5.0, this.zoomLevel * zoomDelta));
        this.applyZoom(targetZoom, pointerX, pointerY);
        this.drawCanvas();
    }

    onDoubleClick(event: MouseEvent) {
        const rect = this.canvasRef.nativeElement.getBoundingClientRect();
        const screenX = event.clientX - rect.left;
        const screenY = event.clientY - rect.top;
        this.handleDoubleTap(screenX, screenY);
    }

    private applyZoom(newZoom: number, focusScreenX: number, focusScreenY: number) {
        if (Math.abs(newZoom - this.zoomLevel) < 0.001) return;

        const imgPt = this.screenToImage({ x: focusScreenX, y: focusScreenY });
        this.zoomLevel = newZoom;

        if (this.zoomLevel <= 1.001) {
            this.zoomLevel = 1.0;
            this.panX = 0;
            this.panY = 0;
            return;
        }

        const currentScale = this.baseScale * this.zoomLevel;
        this.panX = focusScreenX - ((this.containerWidth - this.img.width * currentScale) / 2 + imgPt.x * currentScale);
        this.panY = focusScreenY - ((this.containerHeight - this.img.height * currentScale) / 2 + imgPt.y * currentScale);

        this.clampPan();
    }

    private handleDoubleTap(screenX: number, screenY: number) {
        if (this.zoomLevel > 1.2) {
            this.zoomLevel = 1.0;
            this.panX = 0;
            this.panY = 0;
        } else {
            this.applyZoom(2.5, screenX, screenY);
        }
        this.drawCanvas();
    }

    public resetZoom() {
        this.zoomLevel = 1.0;
        this.panX = 0;
        this.panY = 0;
        this.drawCanvas();
    }

    private getOriginalCorners(): Array<{ x: number; y: number }> {
        const imgWidth = this.img?.naturalWidth || this.img?.width || 1;
        const imgHeight = this.img?.naturalHeight || this.img?.height || 1;

        return this.corners.map(c => ({
            x: Math.round(Math.max(0, Math.min(imgWidth, c.x))),
            y: Math.round(Math.max(0, Math.min(imgHeight, c.y)))
        }));
    }

    async addPage() {
        if (this.processing) return;
        this.processing = true;

        const loading = await this.loadingCtrl.create({
            message: 'Processing page...',
            spinner: 'crescent'
        });
        await loading.present();

        try {
            const originalCorners = this.getOriginalCorners();
            const croppedImage = await this.docService.cropAndTransform(this.imageData, originalCorners);
            this.sessionPages.push(croppedImage || this.imageData);
        } catch (e) {
            console.error('Error cropping image:', e);
            this.sessionPages.push(this.imageData);
        } finally {
            await loading.dismiss();
            this.processing = false;
        }

        // Now prompt to capture next photo
        if (this.platform.is('hybrid')) {
            try {
                const photo = await this.docService.takePhoto();
                if (photo.dataUrl) {
                    await this.loadNextPhoto(photo.dataUrl);
                }
            } catch (err) {
                console.log('Capture cancelled:', err);
                this.updateTitle();
            }
        } else {
            // Web camera / file fallback
            if (this.pageFileInput) {
                this.pageFileInput.nativeElement.click();
            }
        }
    }

    async onWebPageFileSelected(event: Event) {
        const input = event.target as HTMLInputElement;
        if (input.files && input.files.length > 0) {
            const file = input.files[0];
            const dataUrl = await this.docService.fileToDataUrl(file);
            await this.loadNextPhoto(dataUrl);
            input.value = '';
        }
    }

    async retakeCurrentPhoto() {
        if (this.platform.is('hybrid')) {
            try {
                const photo = await this.docService.takePhoto();
                if (photo.dataUrl) {
                    await this.loadNextPhoto(photo.dataUrl);
                }
            } catch (e) {
                console.log('Retake cancelled', e);
            }
        } else {
            if (this.pageFileInput) {
                this.pageFileInput.nativeElement.click();
            }
        }
    }

    private async loadNextPhoto(photoDataUrl: string) {
        const loading = await this.loadingCtrl.create({
            message: 'Detecting document edges...',
            spinner: 'crescent'
        });
        await loading.present();

        const corners = await this.docService.detectDocumentEdges(photoDataUrl);
        await loading.dismiss();

        this.imageData = photoDataUrl;
        this.detectedCorners = corners || undefined;
        this.updateTitle();
        this.loadImage();
    }

    async cancel() {
        if (this.pageIndex !== undefined || this.returnToEditor) {
            this.docService.clearEdgeDetectionState();
            this.router.navigate(['/editor'], { replaceUrl: true });
            return;
        }

        if (this.sessionPages.length > 0) {
            const alert = await this.alertCtrl.create({
                header: 'Finish Scanning?',
                message: `You have ${this.sessionPages.length} captured page${this.sessionPages.length > 1 ? 's' : ''}. Would you like to finish scanning or discard all pages?`,
                buttons: [
                    {
                        text: 'Discard All',
                        role: 'destructive',
                        handler: () => {
                            this.docService.clearEdgeDetectionState();
                            this.router.navigate(['/home'], { replaceUrl: true });
                        }
                    },
                    {
                        text: 'Finish & Review',
                        handler: () => {
                            this.docService.clearEdgeDetectionState();
                            this.docService.setActiveDocument({
                                images: this.sessionPages,
                                image: this.sessionPages[0],
                                originalName: this.originalName
                            });
                            this.router.navigate(['/editor'], { replaceUrl: true });
                        }
                    },
                    {
                        text: 'Continue Scanning',
                        role: 'cancel'
                    }
                ]
            });
            await alert.present();
            return;
        }

        this.docService.clearEdgeDetectionState();
        this.router.navigate(['/home'], { replaceUrl: true });
    }

    async confirm() {
        if (this.processing) return;
        this.processing = true;

        const originalCorners = this.getOriginalCorners();
        const loading = await this.loadingCtrl.create({
            message: 'Straightening document...',
            spinner: 'crescent'
        });
        await loading.present();

        let croppedImage: string | null = null;
        try {
            croppedImage = await this.docService.cropAndTransform(this.imageData, originalCorners);
        } catch (e) {
            console.error('Error cropping image:', e);
            croppedImage = this.imageData;
        } finally {
            await loading.dismiss();
            this.processing = false;
        }

        const finalImage = croppedImage || this.imageData;

        if (this.pageIndex !== undefined) {
            const activeDoc = this.docService.getActiveDocument();
            if (activeDoc) {
                const currentImages = (activeDoc.images && activeDoc.images.length > 0)
                    ? [...activeDoc.images]
                    : (activeDoc.image ? [activeDoc.image] : []);

                if (this.pageIndex >= 0 && this.pageIndex < currentImages.length) {
                    currentImages[this.pageIndex] = finalImage;
                }
                this.docService.setActiveDocument({
                    ...activeDoc,
                    images: currentImages,
                    image: currentImages[0],
                    currentPage: this.pageIndex
                });
            }
            this.docService.clearEdgeDetectionState();
            this.router.navigate(['/editor'], { replaceUrl: true });
            return;
        }

        if (this.returnToEditor) {
            const activeDoc = this.docService.getActiveDocument();
            if (activeDoc) {
                const updatedImages = activeDoc.images ? [...activeDoc.images, finalImage] : [finalImage];
                this.docService.setActiveDocument({
                    ...activeDoc,
                    images: updatedImages,
                    image: updatedImages[0],
                    currentPage: updatedImages.length - 1
                });
            }
            this.docService.clearEdgeDetectionState();
            this.router.navigate(['/editor'], { replaceUrl: true });
            return;
        }

        if (this.isMultiScan || this.sessionPages.length > 0) {
            this.sessionPages.push(finalImage);
            this.docService.clearEdgeDetectionState();
            this.docService.setActiveDocument({
                images: this.sessionPages,
                image: this.sessionPages[0],
                originalName: this.originalName
            });
            this.router.navigate(['/editor'], { replaceUrl: true });
            return;
        }

        this.docService.clearEdgeDetectionState();
        this.docService.setActiveDocument({
            images: [finalImage],
            image: finalImage,
            originalName: this.originalName
        });
        this.router.navigate(['/editor'], { replaceUrl: true });
    }
}
