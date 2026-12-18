import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { APP_LOGO, APP_NAME, NHM_LOGO, NTEP_LOGO } from '../../core/constants/branding';

@Component({
  selector: 'app-privacy-policy',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './privacy-policy.component.html',
  styleUrl: './privacy-policy.component.scss',
})
export class PrivacyPolicyComponent {
  readonly appLogo = APP_LOGO;
  readonly nhmLogo = NHM_LOGO;
  readonly ntepLogo = NTEP_LOGO;
  readonly appName = APP_NAME;
  readonly effectiveDate = '18 December 2025';
  readonly lastUpdated = '18 December 2025';
}
