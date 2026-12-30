import { GeminiRateLimiterService, GeminiRateLimitError } from '../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service.js';

describe('GeminiRateLimiterService', () => {
  let service: GeminiRateLimiterService;
  let mockConfigService: Record<string, jest.Mock>;

  beforeEach(() => {
    mockConfigService = {
      get: jest.fn().mockReturnValue(undefined), // All default values
    };

    // Create instance directly (no DI needed for this class — it's standalone)
    service = new GeminiRateLimiterService(mockConfigService as any);
    service.onModuleInit();
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  describe('canProceed', () => {
    it('should return true when under limits', () => {
      expect(service.canProceed('embedding')).toBe(true);
    });

    it('should return false when RPM exceeded', () => {
      // Record 12 requests (default RPM limit)
      for (let i = 0; i < 12; i++) {
        service.record('embedding');
      }
      expect(service.canProceed('embedding')).toBe(false);
    });

    it('should return true when disabled', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_RATE_LIMITER_ENABLED') return 'false';
        return undefined;
      });
      const disabledService = new GeminiRateLimiterService(mockConfigService as any);
      disabledService.onModuleInit();

      // Even with many records, should return true
      for (let i = 0; i < 100; i++) {
        disabledService.record('embedding');
      }
      expect(disabledService.canProceed('embedding')).toBe(true);

      disabledService.onModuleDestroy();
    });

    it('should return false when in cooldown', () => {
      service.handleRateLimitHit('embedding', 60000);
      expect(service.canProceed('embedding')).toBe(false);
    });
  });

  describe('acquire', () => {
    it('should succeed when under limits', async () => {
      await expect(service.acquire('embedding')).resolves.toBeUndefined();
    });

    it('should throw GeminiRateLimitError when RPM exceeded', async () => {
      for (let i = 0; i < 12; i++) {
        service.record('embedding');
      }
      await expect(service.acquire('embedding'))
        .rejects.toThrow(GeminiRateLimitError);
    });

    it('should throw GeminiRateLimitError when in cooldown', async () => {
      service.handleRateLimitHit('embedding', 60000);
      try {
        await service.acquire('embedding');
        fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GeminiRateLimitError);
        expect((e as GeminiRateLimitError).resourceType).toBe('embedding');
        expect((e as GeminiRateLimitError).retryAfterMs).toBeGreaterThan(0);
      }
    });

    it('should not throw when disabled', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_RATE_LIMITER_ENABLED') return 'false';
        return undefined;
      });
      const disabledService = new GeminiRateLimiterService(mockConfigService as any);
      disabledService.onModuleInit();

      await expect(disabledService.acquire('flash')).resolves.toBeUndefined();
      disabledService.onModuleDestroy();
    });
  });

  describe('record', () => {
    it('should increment counters', () => {
      service.record('flash');
      service.record('flash');
      const status = service.getStatus();
      expect(status.flash.currentRPM).toBe(2);
      expect(status.flash.currentRPD).toBe(2);
    });

    it('should do nothing when disabled', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_RATE_LIMITER_ENABLED') return 'false';
        return undefined;
      });
      const disabledService = new GeminiRateLimiterService(mockConfigService as any);
      disabledService.onModuleInit();

      disabledService.record('embedding');
      // No state tracking when disabled, getStatus will still work
      disabledService.onModuleDestroy();
    });
  });

  describe('handleRateLimitHit', () => {
    it('should activate cooldown', () => {
      service.handleRateLimitHit('embedding', 5000);
      expect(service.isInCooldown('embedding')).toBe(true);
    });

    it('should use default cooldown when retryAfterMs not provided', () => {
      service.handleRateLimitHit('flash');
      expect(service.isInCooldown('flash')).toBe(true);
    });

    it('should not activate cooldown when disabled', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_RATE_LIMITER_ENABLED') return 'false';
        return undefined;
      });
      const disabledService = new GeminiRateLimiterService(mockConfigService as any);
      disabledService.onModuleInit();

      disabledService.handleRateLimitHit('embedding', 5000);
      expect(disabledService.isInCooldown('embedding')).toBe(false);
      disabledService.onModuleDestroy();
    });
  });

  describe('isInCooldown', () => {
    it('should return false when no cooldown active', () => {
      expect(service.isInCooldown('embedding')).toBe(false);
    });

    it('should return false when disabled', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_RATE_LIMITER_ENABLED') return 'false';
        return undefined;
      });
      const disabledService = new GeminiRateLimiterService(mockConfigService as any);
      disabledService.onModuleInit();

      expect(disabledService.isInCooldown('embedding')).toBe(false);
      disabledService.onModuleDestroy();
    });
  });

  describe('getStatus', () => {
    it('should return status for both resource types', () => {
      service.record('embedding');
      service.record('flash');
      service.record('flash');

      const status = service.getStatus();
      expect(status.embedding.currentRPM).toBe(1);
      expect(status.embedding.maxRPM).toBe(12);
      expect(status.embedding.inCooldown).toBe(false);
      expect(status.embedding.cooldownEndsAt).toBeNull();

      expect(status.flash.currentRPM).toBe(2);
      expect(status.flash.maxRPM).toBe(12);
    });
  });

  describe('config parsing', () => {
    it('should use custom RPM/RPD from config', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        const values: Record<string, any> = {
          GEMINI_EMBEDDING_RPM: '20',
          GEMINI_EMBEDDING_RPD: '2000',
          GEMINI_FLASH_RPM: '15',
          GEMINI_FLASH_RPD: '1500',
        };
        return values[key];
      });

      const customService = new GeminiRateLimiterService(mockConfigService as any);
      customService.onModuleInit();

      const status = customService.getStatus();
      expect(status.embedding.maxRPM).toBe(20);
      expect(status.embedding.maxRPD).toBe(2000);
      expect(status.flash.maxRPM).toBe(15);
      expect(status.flash.maxRPD).toBe(1500);

      customService.onModuleDestroy();
    });

    it('should use defaults for invalid config values', () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'GEMINI_EMBEDDING_RPM') return 'not-a-number';
        if (key === 'GEMINI_EMBEDDING_RPD') return '-5';
        return undefined;
      });

      const service2 = new GeminiRateLimiterService(mockConfigService as any);
      service2.onModuleInit();

      const status = service2.getStatus();
      expect(status.embedding.maxRPM).toBe(12); // default (NaN is not finite)
      expect(status.embedding.maxRPD).toBe(1400); // default (-5 < 0, falls back to default 1400)

      service2.onModuleDestroy();
    });
  });
});
