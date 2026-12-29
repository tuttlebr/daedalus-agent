import {
  DEFAULT_IMAGE_MODEL,
  cleanImageParamsForModel,
  getImageModelCapabilities,
  getImageOutputMimeType,
  resolveImageModel,
  removeImageParamKeys,
  validateImageSize,
  validateImageParamsForSubmit,
} from '@/utils/app/imageModelCapabilities';

import { describe, expect, it } from 'vitest';

describe('image model capabilities', () => {
  it('retains every size offered by the picker through validation', () => {
    for (const size of getImageModelCapabilities(DEFAULT_IMAGE_MODEL).sizes) {
      expect(cleanImageParamsForModel({ size }).size).toBe(size);
      expect(validateImageParamsForSubmit({ size }).valid).toBe(true);
    }
  });

  it('supports GIF settings in both modes and clears them for still output', () => {
    const params = {
      output_format: 'gif' as const,
      frame_count: 3,
      frame_duration_ms: 125,
      size: '256x256' as const,
    };
    expect(validateImageParamsForSubmit(params).valid).toBe(true);
    expect(
      cleanImageParamsForModel({ ...params, output_compression: 50 }),
    ).toEqual(params);
    expect(getImageOutputMimeType(params)).toBe('image/gif');
    expect(
      validateImageParamsForSubmit(params, DEFAULT_IMAGE_MODEL, 'edit').valid,
    ).toBe(true);
    expect(
      cleanImageParamsForModel(params, DEFAULT_IMAGE_MODEL, 'edit'),
    ).toEqual(params);
    expect(
      cleanImageParamsForModel({ ...params, output_format: 'png' }),
    ).toEqual({ output_format: 'png' });
    expect(removeImageParamKeys({ ...params, prompt: 'loop' })).toEqual({
      prompt: 'loop',
    });
  });

  it('rejects GIF masks and the image-to-GIF frame limit without silently changing options', () => {
    expect(
      validateImageParamsForSubmit(
        { output_format: 'gif' },
        DEFAULT_IMAGE_MODEL,
        'edit',
        true,
      ).reason,
    ).toContain('does not support masks');
    expect(
      validateImageParamsForSubmit(
        { output_format: 'gif', frame_count: 17 },
        DEFAULT_IMAGE_MODEL,
        'edit',
      ).valid,
    ).toBe(false);
    expect(
      validateImageParamsForSubmit(
        { output_format: 'gif', frame_count: 16 },
        DEFAULT_IMAGE_MODEL,
        'edit',
      ).valid,
    ).toBe(true);
  });

  it.each([
    { output_format: 'gif', frame_count: 1 },
    { output_format: 'gif', frame_count: 65 },
    { output_format: 'gif', frame_count: 3.5 },
    { output_format: 'gif', frame_duration_ms: 19 },
    { output_format: 'gif', frame_duration_ms: 2001 },
    { output_format: 'gif', background: 'transparent' },
    { output_format: 'gif', size: '257x256' },
    { output_format: 'png', frame_count: 3 },
  ])('rejects invalid GIF settings %j', (params) => {
    expect(validateImageParamsForSubmit(params).valid).toBe(false);
  });

  it('uses Sunburst and exposes every GPT Image 2.6 quality level', () => {
    expect(DEFAULT_IMAGE_MODEL).toBe('gpt-image-2.6-sunburst');
    expect(getImageModelCapabilities(DEFAULT_IMAGE_MODEL).qualities).toEqual([
      'auto',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(resolveImageModel('gpt-image-2')).toBe(DEFAULT_IMAGE_MODEL);
    expect(resolveImageModel('gpt-image-2.5-sunburst')).toBe(
      DEFAULT_IMAGE_MODEL,
    );
    expect(getImageModelCapabilities(DEFAULT_IMAGE_MODEL).complexities).toEqual(
      ['low', 'medium', 'high'],
    );
  });

  it('cleans unsupported GPT Image 2.6 Sunburst params', () => {
    expect(
      cleanImageParamsForModel(
        {
          quality: 'high',
          size: '2048x2048',
          output_format: 'webp',
          output_compression: 82.4,
          background: 'transparent',
          moderation: 'low',
          input_fidelity: 'high',
          n: 99,
        },
        'gpt-image-2.6-sunburst',
      ),
    ).toEqual({
      quality: 'high',
      size: '2048x2048',
      output_format: 'webp',
      output_compression: 82,
      background: 'transparent',
      moderation: 'low',
      n: 8,
    });
  });

  it('uses PNG when transparent output is combined with JPEG', () => {
    expect(
      cleanImageParamsForModel({
        output_format: 'jpeg',
        output_compression: 60,
        background: 'transparent',
      }),
    ).toEqual({ output_format: 'png', background: 'transparent' });
  });

  it('drops compression when the output format does not support it', () => {
    expect(
      cleanImageParamsForModel({
        output_format: 'png',
        output_compression: 50,
      }),
    ).toEqual({ output_format: 'png' });
  });

  it('keeps moderation for generate and drops it for edit', () => {
    expect(
      cleanImageParamsForModel(
        { moderation: 'low' },
        'gpt-image-2.6-sunburst',
        'generate',
      ),
    ).toEqual({ moderation: 'low' });
    expect(
      cleanImageParamsForModel(
        { moderation: 'low' },
        'gpt-image-2.6-sunburst',
        'edit',
      ),
    ).toEqual({});
  });

  it('maps generated output formats to the source MIME type used for edits', () => {
    expect(getImageOutputMimeType()).toBe('image/png');
    expect(getImageOutputMimeType({ output_format: 'jpeg' })).toBe(
      'image/jpeg',
    );
    expect(getImageOutputMimeType({ output_format: 'webp' })).toBe(
      'image/webp',
    );
  });

  it('accepts valid popular and custom sizes', () => {
    expect(validateImageSize('1024x1024').valid).toBe(true);
    expect(validateImageSize('2048x1152').valid).toBe(true);
    expect(validateImageSize('1152x2048').valid).toBe(true);
    expect(validateImageSize('2048x3072').valid).toBe(true);
    expect(validateImageSize('3840x2160').valid).toBe(true);
  });

  it('rejects custom sizes that violate GPT Image 2.6 Sunburst constraints', () => {
    expect(validateImageSize('1024x4096').reason).toContain('Maximum edge');
    expect(validateImageSize('1000x1000').reason).toContain('multiples of 16');
    expect(validateImageSize('512x512').reason).toContain('at least');
    expect(validateImageSize('3840x3840').reason).toContain('at most');
    expect(validateImageSize('3840x1024').reason).toContain('3:1');
  });

  it('validates request params before submit', () => {
    expect(validateImageParamsForSubmit({ size: '2048x2048' }).valid).toBe(
      true,
    );
    expect(validateImageParamsForSubmit({ size: '2048 by 2048' })).toEqual({
      valid: false,
      reason: 'Use WIDTHxHEIGHT, for example 2048x2048.',
    });
  });

  it.each(['generate', 'edit'] as const)(
    'preserves explicit complexity for %s',
    (mode) => {
      for (const complexity of ['low', 'medium', 'high'] as const) {
        expect(
          cleanImageParamsForModel(
            { complexity, quality: 'max' },
            DEFAULT_IMAGE_MODEL,
            mode,
          ),
        ).toEqual({ complexity, quality: 'max' });
      }
      expect(cleanImageParamsForModel({}, DEFAULT_IMAGE_MODEL, mode)).toEqual(
        {},
      );
      expect(
        cleanImageParamsForModel(
          { complexity: 'auto' },
          DEFAULT_IMAGE_MODEL,
          mode,
        ),
      ).toEqual({});
      expect(
        removeImageParamKeys({ prompt: 'fixture', complexity: 'auto' }),
      ).toEqual({ prompt: 'fixture' });
      expect(validateImageParamsForSubmit({ complexity: 'auto' }).valid).toBe(
        false,
      );
    },
  );
});
