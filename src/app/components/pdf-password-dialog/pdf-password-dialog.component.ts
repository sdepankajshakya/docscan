import { Component, Input, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
    ModalController,
    IonItem,
    IonInput,
    IonButton,
    IonIcon,
    IonSpinner
} from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import {
    lockClosedOutline,
    eyeOutline,
    eyeOffOutline,
    alertCircleOutline
} from 'ionicons/icons';

@Component({
    selector: 'app-pdf-password-dialog',
    standalone: true,
    imports: [
        CommonModule,
        FormsModule,
        IonItem,
        IonInput,
        IonButton,
        IonIcon,
        IonSpinner
    ],
    template: `
        <div class="password-dialog-overlay" (click)="onBackdropClick($event)">
            <div class="password-dialog-card" (click)="$event.stopPropagation()">
                <div class="dialog-header">
                    <div class="lock-icon-badge">
                        <ion-icon name="lock-closed-outline"></ion-icon>
                    </div>
                    <h2 class="dialog-title">Password Required</h2>
                    <p class="dialog-subtitle">
                        <span *ngIf="fileName" class="file-name">"{{ fileName }}"</span>
                        <span *ngIf="!fileName">This document</span>
                        is password-protected. Enter the password to unlock and open it.
                    </p>
                </div>

                <div class="dialog-body">
                    <ion-item lines="none" class="password-input-item">
                        <ion-input
                            [type]="showPassword ? 'text' : 'password'"
                            [(ngModel)]="password"
                            placeholder="Enter password"
                            (keyup.enter)="unlock()"
                            [disabled]="isSubmitting"
                            autocomplete="off"
                            autocorrect="off"
                            autocapitalize="off"
                            spellcheck="false"
                            class="custom-input">
                        </ion-input>

                        <ion-button
                            fill="clear"
                            slot="end"
                            class="eye-toggle-btn"
                            (click)="togglePasswordVisibility()"
                            [attr.aria-label]="showPassword ? 'Hide password' : 'Show password'"
                            [disabled]="isSubmitting">
                            <ion-icon [name]="showPassword ? 'eye-off-outline' : 'eye-outline'" slot="icon-only"></ion-icon>
                        </ion-button>
                    </ion-item>

                    <div *ngIf="errorMessage" class="error-banner">
                        <ion-icon name="alert-circle-outline"></ion-icon>
                        <span>{{ errorMessage }}</span>
                    </div>
                </div>

                <div class="dialog-footer">
                    <ion-button
                        fill="clear"
                        color="medium"
                        class="cancel-btn"
                        (click)="cancel()"
                        [disabled]="isSubmitting">
                        Cancel
                    </ion-button>

                    <ion-button
                        fill="solid"
                        color="primary"
                        class="unlock-btn"
                        (click)="unlock()"
                        [disabled]="!password || isSubmitting">
                        <ion-spinner *ngIf="isSubmitting" name="crescent" class="btn-spinner"></ion-spinner>
                        <span *ngIf="!isSubmitting">Unlock</span>
                    </ion-button>
                </div>
            </div>
        </div>
    `,
    styles: [`
        :host {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 100%;
            height: 100%;
        }

        .password-dialog-overlay {
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.45);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            z-index: 9999;
            backdrop-filter: blur(2px);
        }

        .password-dialog-card {
            background: var(--ion-background-color, #ffffff);
            border-radius: 18px;
            width: 100%;
            max-width: 380px;
            padding: 24px 20px 20px;
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
            display: flex;
            flex-direction: column;
            animation: modalPopIn 0.2s cubic-bezier(0.16, 1, 0.3, 1);
        }

        @keyframes modalPopIn {
            from {
                opacity: 0;
                transform: scale(0.92);
            }
            to {
                opacity: 1;
                transform: scale(1);
            }
        }

        .dialog-header {
            text-align: center;
            margin-bottom: 16px;
        }

        .lock-icon-badge {
            width: 52px;
            height: 52px;
            border-radius: 50%;
            background: rgba(56, 128, 255, 0.12);
            color: var(--ion-color-primary, #3880ff);
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 0 auto 12px;
            font-size: 26px;
        }

        .dialog-title {
            margin: 0 0 6px;
            font-size: 1.25rem;
            font-weight: 700;
            color: var(--ion-text-color, #1f1f1f);
        }

        .dialog-subtitle {
            margin: 0;
            font-size: 0.875rem;
            line-height: 1.35;
            color: var(--ion-color-step-600, #666666);
            word-break: break-word;
        }

        .file-name {
            font-weight: 600;
            color: var(--ion-text-color, #1f1f1f);
        }

        .dialog-body {
            margin-bottom: 20px;
        }

        .password-input-item {
            --background: var(--ion-color-step-100, #f4f5f8);
            border-radius: 12px;
            --padding-start: 14px;
            --padding-end: 4px;
            --min-height: 48px;
            border: 1px solid var(--ion-color-step-200, #e0e0e0);
            transition: border-color 0.15s ease;
        }

        .password-input-item:focus-within {
            border-color: var(--ion-color-primary, #3880ff);
        }

        .custom-input {
            font-size: 1rem;
            --padding-top: 10px;
            --padding-bottom: 10px;
        }

        .eye-toggle-btn {
            --color: var(--ion-color-step-600, #666666);
            font-size: 20px;
            margin: 0;
            min-height: 44px;
            min-width: 44px;
        }

        .error-banner {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-top: 8px;
            padding: 8px 10px;
            border-radius: 8px;
            background: rgba(235, 68, 90, 0.1);
            color: var(--ion-color-danger, #eb445a);
            font-size: 0.8125rem;
            font-weight: 500;
            line-height: 1.25;
            animation: fadeIn 0.15s ease-in;
        }

        .error-banner ion-icon {
            font-size: 18px;
            flex-shrink: 0;
        }

        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(-4px); }
            to { opacity: 1; transform: translateY(0); }
        }

        .dialog-footer {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: 12px;
        }

        .cancel-btn {
            font-weight: 600;
            font-size: 0.9375rem;
        }

        .unlock-btn {
            --border-radius: 10px;
            font-weight: 600;
            font-size: 0.9375rem;
            min-width: 90px;
        }

        .btn-spinner {
            width: 18px;
            height: 18px;
        }
    `]
})
export class PdfPasswordDialogComponent implements OnInit {
    @Input() fileName: string = '';
    @Input() errorMessage: string = '';
    @Input() unlockCallback?: (password: string) => Promise<{ success: boolean; error?: string }>;

    public password = '';
    public showPassword = false;
    public isSubmitting = false;

    constructor(private modalCtrl: ModalController) {
        addIcons({
            'lock-closed-outline': lockClosedOutline,
            'eye-outline': eyeOutline,
            'eye-off-outline': eyeOffOutline,
            'alert-circle-outline': alertCircleOutline
        });
    }

    ngOnInit() {
        this.password = '';
        this.showPassword = false;
        this.isSubmitting = false;
    }

    togglePasswordVisibility() {
        this.showPassword = !this.showPassword;
    }

    onBackdropClick(event: MouseEvent) {
        if (!this.isSubmitting) {
            this.cancel();
        }
    }

    cancel() {
        if (this.isSubmitting) return;
        this.modalCtrl.dismiss({ cancelled: true });
    }

    async unlock() {
        if (!this.password || this.isSubmitting) return;

        if (this.unlockCallback) {
            this.isSubmitting = true;
            this.errorMessage = '';
            try {
                const result = await this.unlockCallback(this.password);
                if (result.success) {
                    await this.modalCtrl.dismiss({ success: true, password: this.password });
                } else {
                    this.errorMessage = result.error || 'Incorrect password. Please try again.';
                    this.isSubmitting = false;
                }
            } catch (err: any) {
                this.errorMessage = err?.message || 'Failed to unlock PDF. Please try again.';
                this.isSubmitting = false;
            }
        } else {
            this.modalCtrl.dismiss({ success: true, password: this.password });
        }
    }
}

