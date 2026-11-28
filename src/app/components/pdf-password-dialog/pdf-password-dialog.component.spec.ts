import { ComponentFixture, TestBed } from '@angular/core/testing';
import { PdfPasswordDialogComponent } from './pdf-password-dialog.component';
import { ModalController } from '@ionic/angular/standalone';

describe('PdfPasswordDialogComponent', () => {
    let component: PdfPasswordDialogComponent;
    let fixture: ComponentFixture<PdfPasswordDialogComponent>;
    let modalCtrlSpy: jasmine.SpyObj<ModalController>;

    beforeEach(async () => {
        modalCtrlSpy = jasmine.createSpyObj('ModalController', ['dismiss']);

        await TestBed.configureTestingModule({
            imports: [PdfPasswordDialogComponent],
            providers: [
                { provide: ModalController, useValue: modalCtrlSpy }
            ]
        }).compileComponents();

        fixture = TestBed.createComponent(PdfPasswordDialogComponent);
        component = fixture.componentInstance;
        component.fileName = 'secret.pdf';
        fixture.detectChanges();
    });

    it('should create password dialog', () => {
        expect(component).toBeTruthy();
        expect(component.fileName).toBe('secret.pdf');
        expect(component.showPassword).toBeFalse();
    });

    it('should toggle password visibility when togglePasswordVisibility is called', () => {
        expect(component.showPassword).toBeFalse();
        component.togglePasswordVisibility();
        expect(component.showPassword).toBeTrue();
        component.togglePasswordVisibility();
        expect(component.showPassword).toBeFalse();
    });

    it('should dismiss with cancelled: true when cancel is clicked', () => {
        component.cancel();
        expect(modalCtrlSpy.dismiss).toHaveBeenCalledWith({ cancelled: true });
    });

    it('should call unlockCallback and dismiss with success when password is correct', async () => {
        const unlockSpy = jasmine.createSpy('unlockCallback').and.returnValue(Promise.resolve({ success: true }));
        component.unlockCallback = unlockSpy;
        component.password = 'correct_pass';

        await component.unlock();

        expect(unlockSpy).toHaveBeenCalledWith('correct_pass');
        expect(modalCtrlSpy.dismiss).toHaveBeenCalledWith({ success: true, password: 'correct_pass' });
        expect(component.errorMessage).toBe('');
    });

    it('should display error message and keep dialog open when password is incorrect', async () => {
        const unlockSpy = jasmine.createSpy('unlockCallback').and.returnValue(
            Promise.resolve({ success: false, error: 'Incorrect password. Please try again.' })
        );
        component.unlockCallback = unlockSpy;
        component.password = 'wrong_pass';

        await component.unlock();

        expect(unlockSpy).toHaveBeenCalledWith('wrong_pass');
        expect(modalCtrlSpy.dismiss).not.toHaveBeenCalled();
        expect(component.errorMessage).toBe('Incorrect password. Please try again.');
        expect(component.isSubmitting).toBeFalse();
    });
});

