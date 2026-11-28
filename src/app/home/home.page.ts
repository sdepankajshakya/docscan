import { Component, ViewChild, ElementRef, inject, OnDestroy, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonHeader, IonToolbar, IonTitle, IonContent, IonRefresher, IonRefresherContent, IonIcon, IonGrid, IonRow, IonCol, IonTabs, IonTab, IonTabBar, IonTabButton, IonSpinner, IonButton, Platform, LoadingController, ActionSheetController, AlertController, ModalController } from '@ionic/angular/standalone';
import { Router } from '@angular/router';
import { Share } from '@capacitor/share';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { addIcons } from 'ionicons';
import { Subscription } from 'rxjs';
import {
  camera,
  searchOutline,
  homeOutline,
  documentsOutline,
  documentTextOutline,
  checkmarkOutline,
  arrowBackOutline,
  folderOutline,
  imageOutline,
  documentOutline,
  ellipsisVertical,
  trashOutline,
  createOutline,
  shareOutline,
  folderOpenOutline,
  closeCircle,
  gridOutline,
  listOutline,
  swapVerticalOutline,
  informationCircleOutline,
  timeOutline,
  layersOutline
} from 'ionicons/icons';

export type ViewMode = 'grid' | 'list';

export type SortOption =
  | 'date-desc'
  | 'date-asc'
  | 'name-asc'
  | 'name-desc'
  | 'size-desc'
  | 'size-asc'
  | 'pages-desc'
  | 'pages-asc';

import { DocumentProcessingService, ScannedDocument, ExportedImageResult } from '../services/doc-processing.service';
import { PdfPasswordDialogComponent } from '../components/pdf-password-dialog/pdf-password-dialog.component';
import { Filesystem, Directory } from '@capacitor/filesystem';

@Component({
  selector: 'app-home',
  templateUrl: './home.page.html',
  styleUrls: ['./home.page.scss'],
  standalone: true,
  imports: [
    CommonModule,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonContent,
    IonRefresher,
    IonRefresherContent,
    IonIcon,
    IonGrid,
    IonRow,
    IonCol,
    IonTabs,
    IonTab,
    IonTabBar,
    IonTabButton,
    IonSpinner,
    IonButton
],
})
export class HomePage implements OnInit, OnDestroy {

  @ViewChild('fileInput', { static: false })
  fileInput!: ElementRef<HTMLInputElement>;

  public searchQuery = '';

  private docService = inject(DocumentProcessingService);
  private platform = inject(Platform);
  private loadingCtrl = inject(LoadingController);
  private actionSheetCtrl = inject(ActionSheetController);
  private alertCtrl = inject(AlertController);
  private modalCtrl = inject(ModalController);
  private router = inject(Router);
  private cdr = inject(ChangeDetectorRef);
  private backButtonSub?: Subscription;

  documents: ScannedDocument[] = [];

  exportLoading = false;
  exportProgressMessage = '';
  exportProgressPercent = 0;
  exportAbortController: AbortController | null = null;

  public viewMode: ViewMode = 'grid';
  public currentSort: SortOption = 'date-desc';

  constructor() {
    addIcons({
      camera,
      'search-outline': searchOutline,
      'home-outline': homeOutline,
      'documents-outline': documentsOutline,
      'document-text-outline': documentTextOutline,
      'checkmark-outline': checkmarkOutline,
      'arrow-back-outline': arrowBackOutline,
      'folder-outline': folderOutline,
      'image-outline': imageOutline,
      'document-outline': documentOutline,
      'ellipsis-vertical': ellipsisVertical,
      'trash-outline': trashOutline,
      'create-outline': createOutline,
      'share-outline': shareOutline,
      'folder-open-outline': folderOpenOutline,
      'close-circle': closeCircle,
      'grid-outline': gridOutline,
      'list-outline': listOutline,
      'swap-vertical-outline': swapVerticalOutline,
      'information-circle-outline': informationCircleOutline,
      'time-outline': timeOutline,
      'layers-outline': layersOutline
    });
  }

  ngOnInit() {
    try {
      const savedMode = localStorage.getItem('docscan_view_mode') as ViewMode | null;
      if (savedMode === 'grid' || savedMode === 'list') {
        this.viewMode = savedMode;
      }
      const savedSort = localStorage.getItem('docscan_sort_option') as SortOption | null;
      if (savedSort) {
        this.currentSort = savedSort;
      }
    } catch { }

    this.setupBackButtonHandler();
    this.refreshDocuments();
    this.checkForInterruptedProcessing();
  }

  ngOnDestroy() {
    this.backButtonSub?.unsubscribe();
  }

  private setupBackButtonHandler() {
    this.backButtonSub?.unsubscribe();
    this.backButtonSub = this.platform.backButton.subscribeWithPriority(-1, () => {
      if (this.platform.is('android') && this.router.url === '/home') {
        App.exitApp();
      }
    });
  }

  async checkForInterruptedProcessing() {
    const processingState = await this.docService.getProcessingState();
    if (!processingState || !processingState.fileName) {
      return; // No interrupted processing
    }

    // Check if state is recent (less than 1 hour old)
    const stateAge = Date.now() - processingState.timestamp;
    const ONE_HOUR = 60 * 60 * 1000;

    if (stateAge > ONE_HOUR) {
      // State too old, clear it
      await this.docService.clearProcessingState();
      return;
    }

    // Show recovery prompt
    const alert = await this.alertCtrl.create({
      header: 'Resume Processing?',
      message: `Found interrupted processing for "${processingState.fileName}". Resume from page ${processingState.processedPages || 0}?`,
      buttons: [
        {
          text: 'Cancel',
          role: 'cancel',
          handler: async () => {
            await this.docService.clearProcessingState();
          }
        },
        {
          text: 'Resume',
          handler: async () => {
            // Resume processing will be triggered with the saved state
            // The handleFileSelect will detect the state and resume
            console.log('Resuming processing from saved state');
          }
        }
      ]
    });

    await alert.present();
  }

  async refreshDocuments() {
    await this.docService.loadDocuments();
    this.documents = this.docService.documents;
    this.cdr.detectChanges();

    // Pre-load thumbnails and document sizes asynchronously in batches
    const batchSize = 10;
    for (let i = 0; i < this.documents.length; i += batchSize) {
      const chunk = this.documents.slice(i, i + batchSize);
      await Promise.all(chunk.map(async (doc) => {
        if (!doc.displayThumbnail) {
          doc.displayThumbnail = await this.docService.resolveThumbnailUrl(doc);
        }
        if (doc.fileSize === undefined) {
          doc.fileSize = await this.docService.getDocumentSize(doc);
        }
      }));
      this.cdr.detectChanges();
    }
  }

  get filteredDocuments(): ScannedDocument[] {
    const docs = this.documents;
    if (!this.searchQuery) return docs;

    return docs.filter(doc =>
      doc.name.toLowerCase().includes(this.searchQuery.toLowerCase())
    );
  }

  get sortedDocuments(): ScannedDocument[] {
    const list = [...this.filteredDocuments];
    return list.sort((a, b) => {
      switch (this.currentSort) {
        case 'date-desc':
          return this.getDocTimestamp(b) - this.getDocTimestamp(a);
        case 'date-asc':
          return this.getDocTimestamp(a) - this.getDocTimestamp(b);
        case 'name-asc':
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        case 'name-desc':
          return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
        case 'size-desc':
          return (b.fileSize || 0) - (a.fileSize || 0);
        case 'size-asc':
          return (a.fileSize || 0) - (b.fileSize || 0);
        case 'pages-desc':
          return this.getDocPageCount(b) - this.getDocPageCount(a);
        case 'pages-asc':
          return this.getDocPageCount(a) - this.getDocPageCount(b);
        default:
          return 0;
      }
    });
  }

  public setViewMode(mode: ViewMode) {
    this.viewMode = mode;
    try {
      localStorage.setItem('docscan_view_mode', mode);
    } catch { }
    this.cdr.detectChanges();
  }

  public setSort(sort: SortOption) {
    this.currentSort = sort;
    try {
      localStorage.setItem('docscan_sort_option', sort);
    } catch { }
    this.cdr.detectChanges();
  }

  public getSortLabel(sort: SortOption): string {
    switch (sort) {
      case 'date-desc': return 'Date (Newest)';
      case 'date-asc': return 'Date (Oldest)';
      case 'name-asc': return 'Name (A–Z)';
      case 'name-desc': return 'Name (Z–A)';
      case 'size-desc': return 'Size (Largest)';
      case 'size-asc': return 'Size (Smallest)';
      case 'pages-desc': return 'Pages (Highest)';
      case 'pages-asc': return 'Pages (Lowest)';
      default: return 'Sort';
    }
  }

  public isPdfDoc(doc: ScannedDocument): boolean {
    return doc.type === 'pdf' || (!!doc.name && doc.name.toLowerCase().endsWith('.pdf'));
  }

  public getDocPageCount(doc: ScannedDocument): number {
    return doc.pageCount || doc.pageRefs?.length || 1;
  }

  public getDocTimestamp(doc: ScannedDocument): number {
    if (!doc.date) return 0;
    const time = new Date(doc.date).getTime();
    return isNaN(time) ? 0 : time;
  }

  public formatDate(dateStr?: string): string {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  }

  public formatFileSize(bytes?: number): string {
    if (typeof bytes !== 'number' || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async presentSortOptions() {
    const actionSheet = await this.actionSheetCtrl.create({
      header: 'Sort Documents By',
      buttons: [
        {
          text: 'Date Modified (Newest)',
          icon: this.currentSort === 'date-desc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('date-desc')
        },
        {
          text: 'Date Modified (Oldest)',
          icon: this.currentSort === 'date-asc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('date-asc')
        },
        {
          text: 'Name (A to Z)',
          icon: this.currentSort === 'name-asc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('name-asc')
        },
        {
          text: 'Name (Z to A)',
          icon: this.currentSort === 'name-desc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('name-desc')
        },
        {
          text: 'File Size (Largest first)',
          icon: this.currentSort === 'size-desc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('size-desc')
        },
        {
          text: 'File Size (Smallest first)',
          icon: this.currentSort === 'size-asc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('size-asc')
        },
        {
          text: 'Page Count (Highest first)',
          icon: this.currentSort === 'pages-desc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('pages-desc')
        },
        {
          text: 'Page Count (Lowest first)',
          icon: this.currentSort === 'pages-asc' ? 'checkmark-outline' : undefined,
          handler: () => this.setSort('pages-asc')
        },
        {
          text: 'Cancel',
          role: 'cancel'
        }
      ]
    });
    await actionSheet.present();
  }

  async showDocumentInfo(doc: ScannedDocument) {
    const pageCount = this.getDocPageCount(doc);
    const sizeStr = this.formatFileSize(doc.fileSize) || 'Not available';
    const typeStr = this.isPdfDoc(doc) ? 'PDF Document' : 'Image';
    const dateStr = doc.date || 'Unknown';

    const alert = await this.alertCtrl.create({
      header: 'Document Details',
      subHeader: doc.name,
      message: `Type: ${typeStr}\nPages: ${pageCount}\nSize: ${sizeStr}\nModified: ${dateStr}`,
      buttons: [
        {
          text: 'Close',
          role: 'cancel'
        },
        {
          text: 'Open',
          handler: () => {
            this.openDocument(doc);
          }
        }
      ]
    });
    await alert.present();
  }

  async handleRefresh(event: any) {
    await this.refreshDocuments();
    event.target.complete();
  }

  search(event: any) {
    this.searchQuery = event.target.value;
  }

  async presentDocumentOptions(doc: ScannedDocument) {
    const actionSheet = await this.actionSheetCtrl.create({
      header: doc.name,
      buttons: [
        {
          text: 'Details & Info',
          icon: 'information-circle-outline',
          handler: () => {
            this.showDocumentInfo(doc);
          }
        },
        {
          text: 'Share',
          icon: 'share-outline',
          handler: () => {
            this.shareDocument(doc);
          }
        },
        {
          text: 'Rename',
          icon: 'create-outline',
          handler: () => {
            this.presentRenameAlert(doc);
          }
        },
        {
          text: 'Save as PDF',
          icon: 'document-text-outline',
          handler: () => {
            this.saveAsPDF(doc);
          }
        },
        {
          text: 'Save as Image',
          icon: 'image-outline',
          handler: () => {
            this.saveAsImage(doc);
          }
        },
        {
          text: 'Delete',
          role: 'destructive',
          icon: 'trash-outline',
          handler: async () => {
            await this.docService.deleteDocument(doc);
            this.documents = this.docService.documents;
          }
        }
      ],
    });

    await actionSheet.present();
  }

  async presentRenameAlert(doc: ScannedDocument) {
    const alert = await this.alertCtrl.create({
      header: 'Rename Document',
      inputs: [
        {
          name: 'name',
          type: 'text',
          placeholder: 'Filename',
          value: doc.name
        }
      ],
      buttons: [
        {
          text: 'Cancel',
          role: 'cancel'
        },
        {
          text: 'Save',
          handler: (data) => {
            if (data.name) {
              this.docService.renameDocument(doc, data.name);
            }
          }
        }
      ]
    });
    await alert.present();
  }

  async shareDocument(doc: ScannedDocument) {
    if (!doc.fullImage) return;

    const loading = await this.loadingCtrl.create({
      message: 'Preparing document for sharing...',
      spinner: 'crescent'
    });
    await loading.present();

    try {
      const { Filesystem, Directory } = await import('@capacitor/filesystem');
      const { Capacitor } = await import('@capacitor/core');

      let shareUrl = doc.fullImage;

      // If stored as filename, copy to shareable location
      if (!doc.fullImage.startsWith('data:')) {
        try {
          // Load the file from private storage
          const fileContent = await Filesystem.readFile({
            path: doc.fullImage,
            directory: Directory.Data
          });

          // Copy to Cache directory (shareable on Android)
          const fileName = doc.fullImage.split('/').pop() || 'document.jpg';
          await Filesystem.writeFile({
            path: fileName,
            data: fileContent.data,
            directory: Directory.Cache
          });

          // Get shareable URI
          if (Capacitor.getPlatform() === 'android') {
            const uriResult = await Filesystem.getUri({
              path: fileName,
              directory: Directory.Cache
            });
            shareUrl = uriResult.uri;
          } else {
            // iOS
            const uriResult = await Filesystem.getUri({
              path: fileName,
              directory: Directory.Cache
            });
            shareUrl = uriResult.uri;
          }

          await loading.dismiss();

          await Share.share({
            title: doc.name,
            text: 'Shared via DocScan',
            url: shareUrl,
            dialogTitle: 'Share Document'
          });

          // Clean up cache after sharing
          this.cleanupCacheFiles();
        } catch (e) {
          await loading.dismiss();
          console.error('Error sharing document:', e);
        }
      } else {
        // Web/Data URL sharing
        await loading.dismiss();
        await Share.share({
          title: doc.name,
          text: 'Shared via DocScan',
          url: doc.fullImage,
          dialogTitle: 'Share Document'
        });
      }
    } catch (e) {
      console.error('Error sharing', e);
    }
  }

  /**
   * Clean up old cache files to prevent storage bloat
   * Removes files older than 24 hours
   */
  private async cleanupCacheFiles() {
    try {
      const { Filesystem, Directory } = await import('@capacitor/filesystem');
      const files = await Filesystem.readdir({
        path: '.',
        directory: Directory.Cache
      });

      const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);

      for (const file of files.files) {
        // Delete files older than 24 hours
        if (file.mtime && file.mtime < oneDayAgo) {
          try {
            await Filesystem.deleteFile({
              path: file.name,
              directory: Directory.Cache
            });
            console.log('Cleaned up cache file:', file.name);
          } catch (e) {
            console.warn('Failed to delete cache file:', file.name, e);
          }
        }
      }
    } catch (e) {
      console.warn('Cache cleanup failed (non-critical):', e);
    }
  }

  async openDocument(doc: ScannedDocument) {
    if (!doc.fullImage) return;

    const loading = await this.loadingCtrl.create({
      message: 'Opening document...',
      duration: 2000
    });
    await loading.present();

    let imageSrc = doc.fullImage;
    // If it's a file path (not base64), load it
    if (!doc.fullImage.startsWith('data:')) {
      const loaded = await this.docService.loadDocumentImage(doc.fullImage);
      if (loaded) {
        imageSrc = loaded;
      } else {
        await loading.dismiss();
        return;
      }
    }

    // Check if it is a PDF -> Extract pages incrementally
    if (doc.type === 'pdf' || imageSrc.startsWith('data:application/pdf')) {
      try {
        loading.message = 'Processing PDF pages...';
        const pages = await this.docService.extractPagesFromPDFData(imageSrc, {
          saveToTempFiles: true,
          virtualize: true,
          onProgress: (pageNum, totalPages) => {
            loading.message = `Processing PDF page ${pageNum} of ${totalPages}...`;
          }
        });
        await loading.dismiss();

        if (pages.length > 0) {
          this.docService.setActiveDocument({
            images: pages,
            image: pages[0],
            originalName: doc.name,
            originalDoc: doc,
            wasPasswordProtected: false
          });
          this.router.navigate(['/editor']);
        }
        return;
      } catch (e: any) {
        await loading.dismiss();
        if (this.docService.isPasswordRequiredError(e)) {
          const unlocked = await this.promptAndUnlockPdf(imageSrc, doc.name, true);
          if (unlocked && unlocked.pages.length > 0) {
            this.docService.setActiveDocument({
              images: unlocked.pages,
              image: unlocked.pages[0],
              originalName: doc.name,
              originalDoc: doc,
              wasPasswordProtected: true
            });
            this.router.navigate(['/editor']);
          }
          return;
        } else if (this.docService.isUnsupportedEncryptionError(e)) {
          await this.showPdfErrorAlert('Unsupported Encryption', 'This PDF uses an unsupported encryption format that cannot be opened.');
          return;
        } else if (this.docService.isCorruptedPdfError(e)) {
          await this.showPdfErrorAlert('Corrupted PDF', 'This file is corrupted or not a valid PDF document.');
          return;
        } else {
          console.error('Error parsing PDF', e);
          await this.showPdfErrorAlert('Open Error', 'Could not open PDF file.');
          return;
        }
      }
    }

    await loading.dismiss();

    this.docService.setActiveDocument({
      image: imageSrc,
      originalName: doc.name,
      originalDoc: doc
    });
    this.router.navigate(['/editor']);
  }

  async takePhoto() {
    // If running on a hybrid device (iOS/Android), use the Native Camera
    if (this.platform.is('hybrid')) {
      try {
        const photo = await this.docService.takePhoto();

        if (photo.dataUrl) {
          await this.detectAndCrop(photo.dataUrl, undefined, { sessionPages: [], isMultiScan: true });
        }
      } catch (error) {
        console.error('User cancelled or error:', error);
      }
    } else {
      // On Web, use the file input to preserve filename
      this.openFilePicker();
    }
  }

  // Action for Files Tab – opens the native system file picker directly,
  // supporting images and PDFs, single or multiple selection on all platforms.
  openFilePicker() {
    this.fileInput.nativeElement.click();
  }

  // Action for Home Tab
  goHome() {
    this.searchQuery = '';
  }

  private updateLoadingText(loading: HTMLIonLoadingElement, message: string) {
    if (!loading) return;
    loading.message = message;
    const content = loading.shadowRoot?.querySelector('.loading-content') as HTMLElement | null
      || loading.querySelector?.('.loading-content') as HTMLElement | null;
    if (content) {
      content.textContent = message;
    }
  }

  async showPdfErrorAlert(header: string, message: string) {
    const alert = await this.alertCtrl.create({
      header,
      message,
      buttons: ['OK']
    });
    await alert.present();
  }

  async promptAndUnlockPdf(
    base64Data: string,
    filename: string,
    virtualize: boolean = true
  ): Promise<{ pages: string[]; wasProtected: boolean } | null> {
    const modal = await this.modalCtrl.create({
      component: PdfPasswordDialogComponent,
      componentProps: {
        fileName: filename,
        unlockCallback: async (password: string) => {
          try {
            const pages = await this.docService.extractPagesFromPDFData(base64Data, {
              saveToTempFiles: true,
              virtualize,
              password
            });
            if (pages.length > 0) {
              return { success: true };
            }
            return { success: false, error: 'No pages found in this document.' };
          } catch (err: any) {
            if (this.docService.isIncorrectPasswordError(err)) {
              return { success: false, error: 'Incorrect password. Please try again.' };
            } else if (this.docService.isUnsupportedEncryptionError(err)) {
              return { success: false, error: 'This PDF uses an unsupported encryption algorithm.' };
            } else {
              return { success: false, error: 'Failed to unlock PDF. Please verify password.' };
            }
          }
        }
      },
      backdropDismiss: false
    });

    await modal.present();
    const { data } = await modal.onWillDismiss();

    if (data && data.success && data.password) {
      const pages = await this.docService.extractPagesFromPDFData(base64Data, {
        saveToTempFiles: true,
        virtualize,
        password: data.password
      });
      return { pages, wasProtected: true };
    }

    return null;
  }

  async handleFileSelect(event: Event) {
    const input = event.target as HTMLInputElement;
    if (!input.files || input.files.length === 0) return;

    const rawFiles = Array.from(input.files);
    input.value = '';

    // Step 1: Show immediate UI feedback so the user never wonders whether the app has responded
    let loading = await this.loadingCtrl.create({
      message: `Preparing files: 0/${rawFiles.length}...`,
      spinner: 'crescent',
      backdropDismiss: false
    });
    await loading.present();

    // Yield control to the browser paint cycle to ensure the spinner & overlay appear immediately
    await new Promise(r => setTimeout(r, 20));

    const isPdf = (file: File) => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImage = (file: File) => file.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif|heic|tiff?)$/i.test(file.name);

    // Validate size and filter valid files, skipping individual oversized or unsupported files
    const validFiles: File[] = [];
    let oversizedCount = 0;

    for (const file of rawFiles) {
      if (isPdf(file) || isImage(file)) {
        const sizeValidation = this.docService.validateFileSize(file.size);
        if (sizeValidation.valid) {
          validFiles.push(file);
        } else {
          oversizedCount++;
          console.warn(`File "${file.name}" exceeds maximum allowed size and was skipped.`);
        }
      } else {
        console.warn(`File "${file.name}" has an unsupported format and was skipped.`);
      }
    }

    if (validFiles.length === 0) {
      await loading.dismiss();
      if (oversizedCount > 0) {
        alert('Selected file(s) exceeded the maximum file size limit.');
      } else {
        alert('No supported image or PDF files selected.');
      }
      return;
    }

    // 1. Single Image file -> detect and crop
    if (validFiles.length === 1 && isImage(validFiles[0])) {
      await loading.dismiss();
      const file = validFiles[0];
      const filename = file.name;
      const dataUrl = await this.docService.fileToDataUrl(file);
      await this.detectAndCrop(dataUrl, filename.replace(/\.[^/.]+$/, ""), { sessionPages: [], isMultiScan: true });
      return;
    }

    // 2. Single PDF file -> extract pages
    if (validFiles.length === 1 && isPdf(validFiles[0])) {
      const file = validFiles[0];
      const filename = file.name;
      this.updateLoadingText(loading, 'Processing PDF...');

      try {
        await this.docService.saveProcessingState({
          fileName: filename,
          progress: 0,
          timestamp: Date.now()
        });

        const base64Data = await this.docService.fileToDataUrl(file);
        let pages: string[] = [];
        let wasProtected = false;

        try {
          pages = await this.docService.extractPagesFromPDFData(base64Data, {
            saveToTempFiles: true,
            virtualize: true,
            onProgress: (pageNum, totalPages) => {
              this.updateLoadingText(loading, `Processing PDF page ${pageNum} of ${totalPages}...`);
            }
          });
        } catch (pdfErr: any) {
          await loading.dismiss();
          if (this.docService.isPasswordRequiredError(pdfErr)) {
            const unlocked = await this.promptAndUnlockPdf(base64Data, filename, true);
            if (unlocked) {
              pages = unlocked.pages;
              wasProtected = true;
            } else {
              // User cancelled password dialog cleanly without disrupting the app
              await this.docService.clearProcessingState();
              return;
            }
          } else if (this.docService.isUnsupportedEncryptionError(pdfErr)) {
            await this.docService.clearProcessingState();
            await this.showPdfErrorAlert('Unsupported Encryption', 'This PDF uses an unsupported encryption format that cannot be opened.');
            return;
          } else if (this.docService.isCorruptedPdfError(pdfErr)) {
            await this.docService.clearProcessingState();
            await this.showPdfErrorAlert('Corrupted PDF', 'This file is corrupted or not a valid PDF document.');
            return;
          } else {
            await this.docService.clearProcessingState();
            console.error('PDF processing error:', pdfErr);
            await this.showPdfErrorAlert('Open Error', 'Failed to process PDF document.');
            return;
          }
        }

        if (loading.isConnected) {
          await loading.dismiss();
        }

        if (pages.length > 0) {
          this.docService.setActiveDocument({
            images: pages,
            image: pages[0],
            originalName: filename.replace(/\.pdf$/i, ''),
            wasPasswordProtected: wasProtected
          });

          await this.docService.clearProcessingState();
          this.router.navigate(['/editor']);
        }
      } catch (e: any) {
        if (loading.isConnected) {
          await loading.dismiss();
        }
        await this.docService.clearProcessingState();
        console.error('PDF general error:', e);
        await this.showPdfErrorAlert('Open Error', 'Failed to process PDF. Please check file format.');
      }
      return;
    }

    // 3. Multiple files (multiple images, multiple PDFs, or mixed images & PDFs)
    // Process files in responsive batches with progress feedback and zero unnecessary disk I/O
    const BATCH_SIZE = 8;
    const allPages: string[] = [];
    let processedCount = 0;
    let failedCount = 0;

    try {
      for (let i = 0; i < validFiles.length; i += BATCH_SIZE) {
        const batch = validFiles.slice(i, i + BATCH_SIZE);

        for (const file of batch) {
          processedCount++;
          this.updateLoadingText(loading, `Preparing files: ${processedCount}/${validFiles.length}...`);

          try {
            if (isImage(file)) {
              if (validFiles.length > 4) {
                // Efficient URI handling: use lightweight Object URLs directly from file handles.
                // Avoids converting full-res to Base64 and transferring hundreds of MBs across Capacitor bridge.
                const blobUrl = URL.createObjectURL(file);
                this.docService.registerTempBlobUrl(blobUrl);
                allPages.push(blobUrl);
              } else {
                const dataUrl = await this.docService.fileToDataUrl(file);
                allPages.push(dataUrl);
              }
            } else if (isPdf(file)) {
              const base64Data = await this.docService.fileToDataUrl(file);
              try {
                const pdfPages = await this.docService.extractPagesFromPDFData(base64Data, {
                  saveToTempFiles: true,
                  virtualize: false,
                  onProgress: (pageNum, totalPages) => {
                    this.updateLoadingText(loading, `Preparing files: ${processedCount}/${validFiles.length} (PDF page ${pageNum}/${totalPages})...`);
                  }
                });
                allPages.push(...pdfPages);
              } catch (batchPdfErr: any) {
                if (this.docService.isPasswordRequiredError(batchPdfErr)) {
                  // Hide batch loading while user enters password
                  await loading.dismiss();
                  const unlocked = await this.promptAndUnlockPdf(base64Data, file.name, false);
                  if (unlocked && unlocked.pages.length > 0) {
                    allPages.push(...unlocked.pages);
                  } else {
                    failedCount++;
                  }
                  // Restore loading indicator for remaining batch
                  loading = await this.loadingCtrl.create({
                    message: `Preparing files: ${processedCount}/${validFiles.length}...`,
                    spinner: 'crescent',
                    backdropDismiss: false
                  });
                  await loading.present();
                } else if (this.docService.isUnsupportedEncryptionError(batchPdfErr)) {
                  console.warn(`File "${file.name}" has unsupported encryption and was skipped.`);
                  failedCount++;
                } else if (this.docService.isCorruptedPdfError(batchPdfErr)) {
                  console.warn(`File "${file.name}" is corrupted and was skipped.`);
                  failedCount++;
                } else {
                  console.warn(`Skipping unreadable file "${file.name}":`, batchPdfErr);
                  failedCount++;
                }
              }
            }
          } catch (fileErr) {
            console.warn(`Skipping unreadable or failed file "${file.name}":`, fileErr);
            failedCount++;
          }
        }

        // Yield to the main UI thread between batches so the browser can paint the progress update,
        // process event loop tasks, and prevent frame freezing / ANR
        await new Promise(r => setTimeout(r, 0));
      }
    } catch (e) {
      console.error('Error importing batch files:', e);
    } finally {
      await loading.dismiss();
    }

    if (allPages.length === 0) {
      alert('Could not import the selected files. Please check file permissions or formats.');
      return;
    }

    if (allPages.length === 1) {
      await this.detectAndCrop(allPages[0], validFiles[0].name.replace(/\.[^/.]+$/, ""), { sessionPages: [], isMultiScan: true });
    } else {
      const now = new Date();
      const dateStr = `${now.getFullYear()}${(now.getMonth() + 1).toString().padStart(2, '0')}${now.getDate().toString().padStart(2, '0')}_${now.getHours().toString().padStart(2, '0')}${now.getMinutes().toString().padStart(2, '0')}`;
      const name = validFiles.length === 1 ? validFiles[0].name.replace(/\.[^/.]+$/, "") : `Doc_${dateStr}`;

      this.docService.setActiveDocument({
        images: allPages,
        image: allPages[0],
        originalName: name
      });
      this.router.navigate(['/editor']);
    }
  }

  async saveAsPDF(doc: ScannedDocument) {
    if (!doc.fullImage) return;

    const loading = await this.loadingCtrl.create({
      message: 'Saving as PDF...'
    });
    await loading.present();

    try {
      const result = await this.docService.saveDocumentAs(doc, 'pdf');
      if (result && result.success && !Capacitor.isNativePlatform()) {
        const alert = await this.alertCtrl.create({
          header: 'PDF Export',
          message: result.message || 'File downloaded successfully.',
          buttons: ['OK']
        });
        await alert.present();
      }
    } catch (e: any) {
      console.error('Error saving PDF', e);
      const alert = await this.alertCtrl.create({
        header: 'Save Error',
        message: e?.message || 'Failed to save PDF.',
        buttons: ['OK']
      });
      await alert.present();
    } finally {
      await loading.dismiss();
    }
  }

  cancelExport() {
    if (this.exportAbortController) {
      this.exportAbortController.abort();
    }
    this.exportLoading = false;
    this.cdr.detectChanges();
  }

  parsePageRange(input: string | undefined | null, totalPages: number): number[] {
    if (!input || !input.trim()) return [];

    const pages = new Set<number>();
    const parts = input.split(/[,;\s]+/);

    for (const part of parts) {
      const clean = part.trim();
      if (!clean) continue;

      if (clean.includes('-')) {
        const [startStr, endStr] = clean.split('-');
        const start = parseInt(startStr, 10);
        const end = parseInt(endStr, 10);
        if (!isNaN(start) && !isNaN(end)) {
          const min = Math.max(1, Math.min(start, end));
          const max = Math.min(totalPages, Math.max(start, end));
          for (let p = min; p <= max; p++) {
            pages.add(p);
          }
        }
      } else {
        const p = parseInt(clean, 10);
        if (!isNaN(p) && p >= 1 && p <= totalPages) {
          pages.add(p);
        }
      }
    }

    return Array.from(pages).sort((a, b) => a - b);
  }

  async saveAsImage(doc: ScannedDocument) {
    if (!doc.fullImage) return;

    let totalPages = 1;
    let password: string | undefined;

    const isPdf = doc.type === 'pdf' ||
      doc.name.toLowerCase().endsWith('.pdf') ||
      (doc.fullImage.startsWith('data:application/pdf') || doc.fullImage.endsWith('.pdf'));

    if (isPdf) {
      try {
        let pdfData = doc.fullImage;
        if (!pdfData.startsWith('data:')) {
          const loaded = await this.docService.loadDocumentImage(doc.fullImage);
          if (loaded) pdfData = loaded;
        }

        // Test open PDF session to verify page count and password requirement
        await this.docService.openPdfSession(pdfData);
        totalPages = this.docService.activePdfSession?.totalPages || 1;
        await this.docService.closePdfSession();
      } catch (err: any) {
        if (this.docService.isPasswordRequiredError(err)) {
          let pdfData = doc.fullImage;
          if (!pdfData.startsWith('data:')) {
            const loaded = await this.docService.loadDocumentImage(doc.fullImage);
            if (loaded) pdfData = loaded;
          }
          const unlocked = await this.promptAndUnlockPdf(pdfData, doc.name, false);
          if (!unlocked) return; // user cancelled unlock
          totalPages = unlocked.pages.length || 1;
          password = (unlocked as any).password;
        } else if (this.docService.isUnsupportedEncryptionError(err)) {
          await this.showPdfErrorAlert('Unsupported Encryption', 'This PDF uses an unsupported encryption format that cannot be opened.');
          return;
        } else if (this.docService.isCorruptedPdfError(err)) {
          await this.showPdfErrorAlert('Corrupted PDF', 'This file is corrupted or not a valid PDF document.');
          return;
        } else {
          totalPages = await this.docService.getDocumentPageCount(doc);
        }
      }
    } else {
      totalPages = await this.docService.getDocumentPageCount(doc);
    }

    // Single-page document: export one image immediately (Requirement 1)
    if (totalPages <= 1) {
      await this.startImageExport(doc, [1], password);
      return;
    }

    // Multi-page document: allow users to export all pages or select specific pages (Requirement 2)
    const alert = await this.alertCtrl.create({
      header: 'Save as Image',
      subHeader: `${doc.name} (${totalPages} pages)`,
      message: 'Choose which pages to export as separate images:',
      buttons: [
        {
          text: `Export All Pages (${totalPages})`,
          handler: () => {
            const allPages = Array.from({ length: totalPages }, (_, i) => i + 1);
            this.startImageExport(doc, allPages, password);
          }
        },
        {
          text: 'Select Specific Pages...',
          handler: () => {
            this.promptPageRangeSelection(doc, totalPages, password);
          }
        },
        {
          text: 'Cancel',
          role: 'cancel'
        }
      ]
    });
    await alert.present();
  }

  async promptPageRangeSelection(doc: ScannedDocument, totalPages: number, password?: string) {
    const alert = await this.alertCtrl.create({
      header: 'Select Pages',
      subHeader: `Total: ${totalPages} pages`,
      message: 'Enter page numbers or ranges (e.g. 1, 3-5):',
      inputs: [
        {
          name: 'range',
          type: 'text',
          placeholder: `1-${totalPages}`,
          value: `1-${Math.min(totalPages, 5)}`
        }
      ],
      buttons: [
        {
          text: 'Cancel',
          role: 'cancel'
        },
        {
          text: 'Export',
          handler: (data) => {
            const pages = this.parsePageRange(data?.range, totalPages);
            if (!pages || pages.length === 0) {
              this.showPdfErrorAlert('Invalid Selection', `Please enter valid page numbers between 1 and ${totalPages}.`);
              return false;
            }
            this.startImageExport(doc, pages, password);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  async startImageExport(doc: ScannedDocument, pages: number[], password?: string) {
    this.exportLoading = true;
    this.exportProgressPercent = 0;
    this.exportProgressMessage = `Preparing ${pages.length} image${pages.length > 1 ? 's' : ''}...`;
    this.exportAbortController = new AbortController();
    this.cdr.detectChanges();

    try {
      const exportedResults = await this.docService.exportDocumentAsImages(doc, {
        pages,
        password,
        abortSignal: this.exportAbortController.signal,
        onProgress: (p) => {
          this.exportProgressPercent = p.percentage;
          this.exportProgressMessage = `Exporting page ${p.current} of ${p.total} (${p.percentage}%)...`;
          this.cdr.detectChanges();
        }
      });

      // Save each page as a separate image file to device storage (Requirement 3)
      for (const item of exportedResults) {
        if (this.exportAbortController.signal.aborted) break;
        if (item.base64Data) {
          await this.docService.saveImageToDeviceStorage(item.fileName, item.base64Data);
        }
      }

      this.exportLoading = false;
      this.cdr.detectChanges();

      // After export, make generated images easy to share or save (Requirement 8)
      await this.promptPostExportActions(exportedResults, doc.name);
    } catch (e: any) {
      this.exportLoading = false;
      this.cdr.detectChanges();

      if (e?.name === 'AbortError') {
        console.log('Image export cancelled by user');
      } else {
        console.error('Export error:', e);
        await this.showPdfErrorAlert('Export Error', e?.message || 'Failed to export images.');
      }
    } finally {
      this.exportAbortController = null;
    }
  }

  async promptPostExportActions(results: ExportedImageResult[], docName: string) {
    if (!results || results.length === 0) return;
    const count = results.length;
    const alert = await this.alertCtrl.create({
      header: 'Export Complete',
      subHeader: count === 1 ? '1 image saved to device' : `${count} images saved to device`,
      message: count === 1
        ? `Saved as ${results[0].fileName}. Would you like to share it?`
        : `Saved as separate images (${results[0].fileName} ... ${results[count - 1].fileName}). Would you like to share them?`,
      buttons: [
        {
          text: count > 1 ? 'Share Images' : 'Share Image',
          handler: () => {
            this.docService.shareExportedImages(results, docName);
          }
        },
        {
          text: 'Done',
          role: 'cancel'
        }
      ]
    });
    await alert.present();
  }

  async detectAndCrop(
    imageData: string,
    originalName?: string,
    options?: { sessionPages?: string[]; isMultiScan?: boolean; returnToEditor?: boolean; pageIndex?: number }
  ) {
    // Show loading while detecting edges
    const loading = await this.loadingCtrl.create({
      message: 'Detecting document edges...',
      spinner: 'crescent'
    });
    await loading.present();

    // Detect edges
    const corners = await this.docService.detectDocumentEdges(imageData);
    await loading.dismiss();

    // Set state for edge adjuster and navigate
    this.docService.setEdgeDetectionState({
      imageData: imageData,
      detectedCorners: corners || undefined,
      originalName: originalName,
      sessionPages: options?.sessionPages || [],
      isMultiScan: options?.isMultiScan,
      returnToEditor: options?.returnToEditor,
      pageIndex: options?.pageIndex
    });

    this.router.navigate(['/edge-adjust']);
  }

  getThumbnailUrl(doc: ScannedDocument): string {
    return doc.displayThumbnail || doc.thumbnail || '';
  }
}