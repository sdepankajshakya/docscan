import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HomePage } from './home.page';
import { DocumentProcessingService, ScannedDocument } from '../services/doc-processing.service';
import { provideRouter, Router } from '@angular/router';
import { ModalController } from '@ionic/angular/standalone';

describe('HomePage - Multi-page scanning & file import', () => {
  let component: HomePage;
  let fixture: ComponentFixture<HomePage>;
  let docService: DocumentProcessingService;
  let router: Router;

  const samplePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  beforeEach(async () => {
    const mockModal = {
      present: jasmine.createSpy('present').and.returnValue(Promise.resolve()),
      onWillDismiss: jasmine.createSpy('onWillDismiss').and.returnValue(Promise.resolve({ data: null }))
    };
    const mockModalCtrl = {
      create: jasmine.createSpy('create').and.returnValue(Promise.resolve(mockModal)),
      dismiss: jasmine.createSpy('dismiss').and.returnValue(Promise.resolve(true))
    };

    await TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [
        DocumentProcessingService,
        { provide: ModalController, useValue: mockModalCtrl },
        provideRouter([])
      ]
    }).compileComponents();

    docService = TestBed.inject(DocumentProcessingService);
    spyOn(docService, 'getProcessingState').and.returnValue(Promise.resolve(null));
    router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.returnValue(Promise.resolve(true));

    fixture = TestBed.createComponent(HomePage);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should handle multi-image file selection and navigate to editor', async () => {
    const file1 = new File(['img1'], 'photo1.jpg', { type: 'image/jpeg' });
    const file2 = new File(['img2'], 'photo2.jpg', { type: 'image/jpeg' });

    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve(samplePng));

    const mockEvent = {
      target: {
        files: [file1, file2],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.images?.length).toBe(2);
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should handle single image file selection with detectAndCrop', async () => {
    const file1 = new File(['img1'], 'single.jpg', { type: 'image/jpeg' });

    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve(samplePng));
    spyOn(component, 'detectAndCrop').and.returnValue(Promise.resolve());

    const mockEvent = {
      target: {
        files: [file1],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(component.detectAndCrop).toHaveBeenCalledWith(
      samplePng,
      'single',
      jasmine.objectContaining({ sessionPages: [], isMultiScan: true })
    );
  });

  it('should open the native file picker when openFilePicker is called', () => {
    // openFilePicker now triggers the hidden file input directly on all platforms.
    const mockInput = { click: jasmine.createSpy('click') };
    (component as any).fileInput = { nativeElement: mockInput };

    component.openFilePicker();

    expect(mockInput.click).toHaveBeenCalled();
  });

  it('should handle multiple PDF files selection and navigate to editor', async () => {
    const pdfFile1 = new File(['%PDF-1.4...1'], 'doc1.pdf', { type: 'application/pdf' });
    const pdfFile2 = new File(['%PDF-1.4...2'], 'doc2.pdf', { type: 'application/pdf' });

    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve('data:application/pdf;base64,JVBERi0xLjQK...'));
    spyOn(docService, 'extractPagesFromPDFData').and.returnValue(Promise.resolve([samplePng, samplePng]));

    const mockEvent = {
      target: {
        files: [pdfFile1, pdfFile2],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.images?.length).toBe(4); // 2 pages from each of the 2 PDFs
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should handle mixed image and PDF files selection and navigate to editor', async () => {
    const imgFile = new File(['img'], 'photo.jpg', { type: 'image/jpeg' });
    const pdfFile = new File(['%PDF-1.4...'], 'doc.pdf', { type: 'application/pdf' });

    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve(samplePng));
    spyOn(docService, 'extractPagesFromPDFData').and.returnValue(Promise.resolve([samplePng]));

    const mockEvent = {
      target: {
        files: [imgFile, pdfFile],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.images?.length).toBe(2); // 1 image + 1 page from PDF
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should continue processing batch when an individual file fails', async () => {
    const goodFile1 = new File(['img1'], 'good1.jpg', { type: 'image/jpeg' });
    const badFile = new File(['bad'], 'bad.jpg', { type: 'image/jpeg' });
    const goodFile2 = new File(['img2'], 'good2.jpg', { type: 'image/jpeg' });

    spyOn(docService, 'fileToDataUrl').and.callFake((file: File) => {
      if (file.name === 'bad.jpg') {
        return Promise.reject(new Error('Corrupt image data'));
      }
      return Promise.resolve(samplePng);
    });

    const mockEvent = {
      target: {
        files: [goodFile1, badFile, goodFile2],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.images?.length).toBe(2); // Successfully processed 2 good files
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should efficiently handle large image batches (>4 files) without bridge disk writes', async () => {
    const files = Array.from({ length: 6 }, (_, i) => new File([`img${i}`], `photo${i}.jpg`, { type: 'image/jpeg' }));

    spyOn(docService, 'registerTempBlobUrl').and.callThrough();
    spyOn(docService, 'savePageToTempCache').and.callFake((dataUrl: string) => Promise.resolve(`temp_page_test_${Math.random()}.jpg`));

    const mockEvent = {
      target: {
        files: files,
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(docService.savePageToTempCache).not.toHaveBeenCalled();
    expect(docService.registerTempBlobUrl).toHaveBeenCalledTimes(6);
    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.images?.length).toBe(6);
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should detect password-protected PDF, prompt dialog, unlock and navigate to editor', async () => {
    const pdfFile = new File(['%PDF-encrypted'], 'secure.pdf', { type: 'application/pdf' });
    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve('data:application/pdf;base64,enc...'));

    const pwError: any = new Error('Password required');
    pwError.name = 'PasswordException';
    pwError.code = 1;

    let callCount = 0;
    spyOn(docService, 'extractPagesFromPDFData').and.callFake((b64, opts) => {
      callCount++;
      if (!opts?.password) {
        return Promise.reject(pwError);
      }
      if (opts.password === 'secret123') {
        return Promise.resolve([samplePng, samplePng]);
      }
      const wrongPwErr: any = new Error('Incorrect password');
      wrongPwErr.name = 'PasswordException';
      wrongPwErr.code = 2;
      return Promise.reject(wrongPwErr);
    });

    spyOn(component, 'promptAndUnlockPdf').and.callFake(async (b64, fn) => {
      // Simulate user entering the correct password
      const pages = await docService.extractPagesFromPDFData(b64, { password: 'secret123' });
      return { pages, wasProtected: true };
    });

    const mockEvent = {
      target: {
        files: [pdfFile],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(component.promptAndUnlockPdf).toHaveBeenCalledWith('data:application/pdf;base64,enc...', 'secure.pdf', true);
    const activeDoc = docService.getActiveDocument();
    expect(activeDoc).toBeTruthy();
    expect(activeDoc?.wasPasswordProtected).toBeTrue();
    expect(activeDoc?.images?.length).toBe(2);
    expect(router.navigate).toHaveBeenCalledWith(['/editor']);
  });

  it('should allow user to cancel password prompt without disrupting the app', async () => {
    const pdfFile = new File(['%PDF-encrypted'], 'secure.pdf', { type: 'application/pdf' });
    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve('data:application/pdf;base64,enc...'));

    const pwError: any = new Error('Password required');
    pwError.name = 'PasswordException';
    pwError.code = 1;
    spyOn(docService, 'extractPagesFromPDFData').and.returnValue(Promise.reject(pwError));

    spyOn(component, 'promptAndUnlockPdf').and.returnValue(Promise.resolve(null)); // User cancelled

    const mockEvent = {
      target: {
        files: [pdfFile],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(component.promptAndUnlockPdf).toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('should show appropriate error message when PDF has unsupported encryption', async () => {
    const pdfFile = new File(['%PDF-unsupported'], 'unsupported.pdf', { type: 'application/pdf' });
    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve('data:application/pdf;base64,unsup...'));

    const unsupError: any = new Error('Unsupported encryption security handler');
    spyOn(docService, 'extractPagesFromPDFData').and.returnValue(Promise.reject(unsupError));
    spyOn(component, 'showPdfErrorAlert').and.returnValue(Promise.resolve());

    const mockEvent = {
      target: {
        files: [pdfFile],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(component.showPdfErrorAlert).toHaveBeenCalledWith(
      'Unsupported Encryption',
      jasmine.stringMatching(/unsupported encryption/i)
    );
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('should show appropriate error message when PDF is corrupted', async () => {
    const pdfFile = new File(['%PDF-bad'], 'corrupted.pdf', { type: 'application/pdf' });
    spyOn(docService, 'fileToDataUrl').and.returnValue(Promise.resolve('data:application/pdf;base64,bad...'));

    const corruptError: any = new Error('Corrupted or invalid PDF format');
    corruptError.name = 'InvalidPDFException';
    spyOn(docService, 'extractPagesFromPDFData').and.returnValue(Promise.reject(corruptError));
    spyOn(component, 'showPdfErrorAlert').and.returnValue(Promise.resolve());

    const mockEvent = {
      target: {
        files: [pdfFile],
        value: ''
      }
    } as any;

    await component.handleFileSelect(mockEvent);

    expect(component.showPdfErrorAlert).toHaveBeenCalledWith(
      'Corrupted PDF',
      jasmine.stringMatching(/corrupted|invalid/i)
    );
    expect(router.navigate).not.toHaveBeenCalled();
  });

  describe('Save as Image functionality', () => {
    it('should correctly parse page ranges', () => {
      expect(component.parsePageRange('1', 5)).toEqual([1]);
      expect(component.parsePageRange('1, 3, 5', 5)).toEqual([1, 3, 5]);
      expect(component.parsePageRange('2-4', 5)).toEqual([2, 3, 4]);
      expect(component.parsePageRange('1-2, 4-5', 5)).toEqual([1, 2, 4, 5]);
      expect(component.parsePageRange('1-100', 4)).toEqual([1, 2, 3, 4]); // Clamped
      expect(component.parsePageRange('', 5)).toEqual([]);
      expect(component.parsePageRange('abc, xyz', 5)).toEqual([]);
    });

    it('should export single-page document immediately without prompting', async () => {
      const doc = {
        name: 'SinglePageDoc',
        date: '2026-11-04',
        thumbnail: 'thumb.jpg',
        fullImage: samplePng,
        type: 'image' as const
      };

      spyOn(docService, 'getDocumentPageCount').and.returnValue(Promise.resolve(1));
      spyOn(component, 'startImageExport').and.returnValue(Promise.resolve());

      await component.saveAsImage(doc);

      expect(docService.getDocumentPageCount).toHaveBeenCalledWith(doc);
      expect(component.startImageExport).toHaveBeenCalledWith(doc, [1], undefined);
    });

    it('should prompt user for page choice when saving multi-page document as image', async () => {
      const doc = {
        name: 'MultiPageDoc',
        date: '2026-11-04',
        thumbnail: 'thumb.jpg',
        fullImage: samplePng,
        type: 'image' as const,
        pageRefs: [samplePng, samplePng, samplePng]
      };

      spyOn(docService, 'getDocumentPageCount').and.returnValue(Promise.resolve(3));
      const alertSpy = jasmine.createSpyObj('HTMLIonAlertElement', ['present']);
      spyOn((component as any).alertCtrl, 'create').and.returnValue(Promise.resolve(alertSpy));

      await component.saveAsImage(doc);

      expect((component as any).alertCtrl.create).toHaveBeenCalledWith(jasmine.objectContaining({
        header: 'Save as Image',
        subHeader: jasmine.stringMatching(/3 pages/)
      }));
      expect(alertSpy.present).toHaveBeenCalled();
    });

    it('should allow user cancellation during image export', () => {
      component.exportAbortController = new AbortController();
      component.exportLoading = true;
      spyOn(component.exportAbortController, 'abort').and.callThrough();

      component.cancelExport();

      expect(component.exportAbortController.signal.aborted).toBeTrue();
      expect(component.exportLoading).toBeFalse();
    });
  });

  describe('Document Library - View Modes, Sorting, Information & Long Filenames', () => {
    const sampleDocs: ScannedDocument[] = [
      {
        name: 'Alpha_Report.pdf',
        date: '2026-05-10T10:00:00.000Z',
        thumbnail: 'thumb1.jpg',
        type: 'pdf',
        pageCount: 5,
        fileSize: 1048576 // 1.0 MB
      },
      {
        name: 'Beta_Invoice_With_A_Very_Long_Filename_That_Exceeds_Normal_Width_Limits_2026_Final_Approved_Signed.jpg',
        date: '2026-08-15T15:30:00.000Z',
        thumbnail: 'thumb2.jpg',
        type: 'image',
        pageCount: 1,
        fileSize: 204800 // 200 KB
      },
      {
        name: 'Gamma_Contract.pdf',
        date: '2026-01-01T08:00:00.000Z',
        thumbnail: 'thumb3.jpg',
        type: 'pdf',
        pageCount: 12,
        fileSize: 5242880 // 5.0 MB
      },
      {
        name: 'Delta_Receipt.jpg',
        date: '2026-11-01T12:00:00.000Z',
        thumbnail: 'thumb4.jpg',
        type: 'image',
        pageCount: 1,
        fileSize: 51200 // 50 KB
      }
    ];

    beforeEach(() => {
      try {
        localStorage.clear();
      } catch { }
      component.documents = [...sampleDocs];
      component.searchQuery = '';
      component.viewMode = 'grid';
      component.currentSort = 'date-desc';
      fixture.detectChanges();
    });

    it('should toggle between Grid and List views and persist to localStorage', () => {
      component.setViewMode('grid');
      expect(component.viewMode).toBe('grid');
      component.setViewMode('list');
      expect(component.viewMode).toBe('list');
      expect(localStorage.getItem('docscan_view_mode')).toBe('list');

      component.setViewMode('grid');
      expect(component.viewMode).toBe('grid');
      expect(localStorage.getItem('docscan_view_mode')).toBe('grid');
    });

    it('should correctly format file sizes into human-readable units', () => {
      expect(component.formatFileSize(0)).toBe('');
      expect(component.formatFileSize(undefined)).toBe('');
      expect(component.formatFileSize(500)).toBe('500 B');
      expect(component.formatFileSize(204800)).toBe('200.0 KB');
      expect(component.formatFileSize(1572864)).toBe('1.5 MB');
    });

    it('should correctly format dates and identify PDF documents', () => {
      expect(component.formatDate('2026-05-10T10:00:00.000Z')).toContain('2026');
      expect(component.isPdfDoc(sampleDocs[0])).toBeTrue();
      expect(component.isPdfDoc(sampleDocs[1])).toBeFalse();
    });

    it('should sort documents by date (newest and oldest)', () => {
      component.setSort('date-desc');
      const sortedNewest = component.sortedDocuments;
      expect(sortedNewest[0].name).toBe('Delta_Receipt.jpg'); // Nov 2026
      expect(sortedNewest[sortedNewest.length - 1].name).toBe('Gamma_Contract.pdf'); // Jan 2026

      component.setSort('date-asc');
      const sortedOldest = component.sortedDocuments;
      expect(sortedOldest[0].name).toBe('Gamma_Contract.pdf'); // Jan 2026
      expect(sortedOldest[sortedOldest.length - 1].name).toBe('Delta_Receipt.jpg'); // Nov 2026
    });

    it('should sort documents by name (A-Z and Z-A)', () => {
      component.setSort('name-asc');
      const sortedAZ = component.sortedDocuments;
      expect(sortedAZ[0].name).toBe('Alpha_Report.pdf');
      expect(sortedAZ[sortedAZ.length - 1].name).toBe('Gamma_Contract.pdf');

      component.setSort('name-desc');
      const sortedZA = component.sortedDocuments;
      expect(sortedZA[0].name).toBe('Gamma_Contract.pdf');
      expect(sortedZA[sortedZA.length - 1].name).toBe('Alpha_Report.pdf');
    });

    it('should sort documents by file size (largest and smallest)', () => {
      component.setSort('size-desc');
      const sortedSizeDesc = component.sortedDocuments;
      expect(sortedSizeDesc[0].name).toBe('Gamma_Contract.pdf'); // 5 MB
      expect(sortedSizeDesc[sortedSizeDesc.length - 1].name).toBe('Delta_Receipt.jpg'); // 50 KB

      component.setSort('size-asc');
      const sortedSizeAsc = component.sortedDocuments;
      expect(sortedSizeAsc[0].name).toBe('Delta_Receipt.jpg'); // 50 KB
      expect(sortedSizeAsc[sortedSizeAsc.length - 1].name).toBe('Gamma_Contract.pdf'); // 5 MB
    });

    it('should sort documents by page count (highest and lowest)', () => {
      component.setSort('pages-desc');
      const sortedPagesDesc = component.sortedDocuments;
      expect(sortedPagesDesc[0].name).toBe('Gamma_Contract.pdf'); // 12 pages
      expect(component.getDocPageCount(sortedPagesDesc[sortedPagesDesc.length - 1])).toBe(1);

      component.setSort('pages-asc');
      const sortedPagesAsc = component.sortedDocuments;
      expect(component.getDocPageCount(sortedPagesAsc[0])).toBe(1);
      expect(component.getDocPageCount(sortedPagesAsc[sortedPagesAsc.length - 1])).toBe(12);
    });

    it('should present document details alert when showDocumentInfo is called', async () => {
      const alertSpy = jasmine.createSpyObj('HTMLIonAlertElement', ['present']);
      spyOn((component as any).alertCtrl, 'create').and.returnValue(Promise.resolve(alertSpy));

      const longDoc = sampleDocs[1];
      await component.showDocumentInfo(longDoc);

      expect((component as any).alertCtrl.create).toHaveBeenCalledWith(jasmine.objectContaining({
        header: 'Document Details',
        subHeader: longDoc.name
      }));
      expect(alertSpy.present).toHaveBeenCalled();
    });

    it('should render long filenames cleanly in List view without breaking layout', () => {
      component.setViewMode('list');
      fixture.detectChanges();

      const listItems = fixture.nativeElement.querySelectorAll('.doc-list-item');
      expect(listItems.length).toBe(4);

      const nameEl = listItems[1].querySelector('.doc-list-name');
      expect(nameEl).toBeTruthy();
      expect(nameEl.getAttribute('title')).toBe(sampleDocs[1].name);
    });

    it('should render thumbnails, type badges, page counts, and sizes in Grid view', () => {
      component.setSort('name-asc');
      component.setViewMode('grid');
      fixture.detectChanges();

      const gridCards = fixture.nativeElement.querySelectorAll('.doc-card');
      expect(gridCards.length).toBe(4);

      const firstCardTypeBadge = gridCards[0].querySelector('.type-badge-preview');
      expect(firstCardTypeBadge.textContent.trim()).toBe('PDF');
    });

    it('should perform smoothly with a large library of 60 documents', async () => {
      const largeLibrary: ScannedDocument[] = Array.from({ length: 60 }, (_, i) => ({
        name: `Document_${i + 1}.pdf`,
        date: new Date(2026, 0, (i % 28) + 1).toISOString(),
        thumbnail: `thumb_${i}.jpg`,
        type: 'pdf',
        pageCount: (i % 10) + 1,
        fileSize: (i + 1) * 102400
      }));

      spyOn(docService, 'loadDocuments').and.returnValue(Promise.resolve());
      spyOnProperty(docService, 'documents', 'get').and.returnValue(largeLibrary);
      await component.refreshDocuments();

      expect(component.documents.length).toBe(60);
      expect(component.sortedDocuments.length).toBe(60);
    });
  });
});
