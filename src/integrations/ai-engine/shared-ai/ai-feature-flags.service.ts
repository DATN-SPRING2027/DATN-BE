import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AI_FEATURE_FLAG_ENV,
  AI_PRODUCT_FEATURES,
  type AiProductFeature,
} from './shared-ai.types';

function isExplicitlyTrue(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    return value.trim().toLowerCase() === 'true';
  }
  return false;
}

/**
 * Centralized Wave 4 AI feature-flag guard (contract §7, #142).
 * All flags default to `false` when unset so unapproved features remain closed.
 */
@Injectable()
export class AiFeatureFlagsService {
  constructor(@Optional() private readonly config?: ConfigService) {}

  isEnabled(feature: AiProductFeature): boolean {
    const envKey = AI_FEATURE_FLAG_ENV[feature];
    if (!envKey || !this.config) return false;
    return isExplicitlyTrue(this.config.get<boolean | string>(envKey));
  }

  /**
   * Fail-closed feature gate. Returns 404 (`AI_FEATURE_DISABLED`) so disabled features
   * behave identically to unmounted routes.
   */
  assertEnabled(feature: AiProductFeature): void {
    if (!this.isEnabled(feature)) {
      throw new NotFoundException({
        code: 'AI_FEATURE_DISABLED',
        message: 'This AI feature is not enabled.',
      });
    }
  }

  getAllFlags(): Readonly<Record<AiProductFeature, boolean>> {
    const result = {} as Record<AiProductFeature, boolean>;
    for (const feature of AI_PRODUCT_FEATURES) {
      result[feature] = this.isEnabled(feature);
    }
    return result;
  }
}
