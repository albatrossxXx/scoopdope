import { CallHandler, ExecutionContext, GoneException } from '@nestjs/common';
import { of } from 'rxjs';
import {
  DEPRECATION_REGISTRY,
  DeprecationInterceptor,
  MIGRATION_GUIDE_URL,
} from './deprecation.interceptor';

describe('DeprecationInterceptor', () => {
  const createContext = (path: string) => {
    const response = { setHeader: jest.fn() };
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ path }),
        getResponse: () => response,
      }),
    } as unknown as ExecutionContext;
    return { context, response };
  };

  const next: CallHandler = { handle: () => of('ok') };

  it('returns 410 Gone for endpoints past their sunset date', () => {
    const interceptor = new DeprecationInterceptor({
      '/api/v0/courses': {
        sunsetDate: '2020-01-01',
        replacementRoute: '/api/v2/courses',
      },
    });
    const { context } = createContext('/api/v0/courses');

    expect(() => interceptor.intercept(context, next)).toThrow(GoneException);

    try {
      interceptor.intercept(context, next);
    } catch (error) {
      const gone = error as GoneException;
      expect(gone.getStatus()).toBe(410);
      expect(gone.getResponse()).toEqual({
        error: 'endpoint_deprecated',
        message:
          'This endpoint was removed on 2020-01-01. Use /api/v2/courses instead.',
        migrationGuide: MIGRATION_GUIDE_URL,
        replacementEndpoint: '/api/v2/courses',
      });
    }
  });

  it('adds Deprecation and Sunset headers for endpoints still in their sunset window', () => {
    const interceptor = new DeprecationInterceptor({
      '/api/v0/courses': {
        sunsetDate: '2999-01-01',
        replacementRoute: '/api/v2/courses',
      },
    });
    const { context, response } = createContext('/api/v0/courses');

    interceptor.intercept(context, next);

    expect(response.setHeader).toHaveBeenCalledWith('Deprecation', 'true');
    expect(response.setHeader).toHaveBeenCalledWith('Sunset', '2999-01-01');
  });

  it('passes through non-deprecated routes untouched', () => {
    const interceptor = new DeprecationInterceptor(DEPRECATION_REGISTRY);
    const { context, response } = createContext('/api/v2/courses');

    interceptor.intercept(context, next);

    expect(response.setHeader).not.toHaveBeenCalled();
  });
});
