'use client';

import { IconChevronDown } from '@tabler/icons-react';
import React, { memo, useEffect, useMemo, useState, useId } from 'react';

import {
  getImageModelCapabilities,
  isPopularImageSize,
  parseImageSize,
  validateImageSize,
  type ImageSize,
  type ImageOutputFormat,
} from '@/utils/app/imageModelCapabilities';

import { Select, Textarea } from '@/components/primitives';

import {
  useImagePanelStore,
  selectMode,
  type ImageParams,
} from '@/state/imagePanelStore';
import classNames from 'classnames';

type Option<V extends string> = { value: V | ''; label: string };

interface ImageSettingsPanelProps {
  variant?: 'sidebar' | 'sheet';
}

export const ImageSettingsPanel = memo(function ImageSettingsPanel({
  variant = 'sidebar',
}: ImageSettingsPanelProps) {
  const model = useImagePanelStore((s) => s.model);
  const setModel = useImagePanelStore((s) => s.setModel);
  const params = useImagePanelStore((s) => s.params);
  const setParam = useImagePanelStore((s) => s.setParam);
  const preserveList = useImagePanelStore((s) => s.preserveList);
  const setPreserveList = useImagePanelStore((s) => s.setPreserveList);
  const mode = useImagePanelStore(selectMode);
  const hasGifInput = useImagePanelStore((s) =>
    s.inputImages.some((image) => image.mimeType === 'image/gif'),
  );
  const preserveId = useId();
  const exact = useImagePanelStore((s) => s.guidance === 'exact');
  const loading = useImagePanelStore((s) => s.loading);

  const caps = getImageModelCapabilities(model);

  const qualityOptions = useMemo(
    () =>
      caps.qualities.map((value) => ({
        value: value === 'auto' ? '' : value,
        label: labelForValue(value),
      })),
    [caps.qualities],
  );

  const sizeOptions = useMemo(
    () =>
      caps.sizes.map((value) => ({
        value: value === 'auto' ? '' : value,
        label: value === 'auto' ? 'Auto' : formatSizeLabel(value),
      })),
    [caps.sizes],
  );

  const formatOptions = useMemo(
    () =>
      caps.outputFormats
        .filter(
          (value) =>
            params.background !== 'transparent' ||
            (value !== 'jpeg' && value !== 'gif'),
        )
        .map((value) => ({
          value,
          label: value === 'gif' ? 'Animated GIF' : value.toUpperCase(),
        })),
    [caps.outputFormats, params.background],
  );

  const backgroundOptions = useMemo(
    () =>
      caps.backgrounds
        .filter(
          (value) => params.output_format !== 'gif' || value !== 'transparent',
        )
        .map((value) => ({
          value: value === 'auto' ? '' : value,
          label:
            value === 'transparent'
              ? 'Transparent (preview)'
              : labelForValue(value),
        })),
    [caps.backgrounds, params.output_format],
  );

  const moderationOptions = useMemo(
    () =>
      caps.moderation.map((value) => ({
        value: value === 'auto' ? '' : value,
        label: labelForValue(value),
      })),
    [caps.moderation],
  );

  const customSize = params.size && !isPopularImageSize(params.size, model);

  return (
    <details
      open
      className={classNames(
        'group/settings min-w-0',
        variant === 'sidebar' ? 'h-full overflow-y-auto p-4' : 'p-4',
      )}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-lg text-sm font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus [&::-webkit-details-marker]:hidden">
        <span>Settings</span>
        <IconChevronDown
          size={18}
          aria-hidden="true"
          className="shrink-0 transition-transform group-open/settings:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      <fieldset className="min-w-0 space-y-5 pt-3" disabled={loading}>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-3">
          <LabeledSelect
            label="Model"
            className="col-span-full"
            value={model}
            options={[{ value: caps.model, label: caps.label }]}
            onChange={(value) => {
              if (value === caps.model) setModel(caps.model);
            }}
          />
          <LabeledSelect
            label="Outputs"
            value={String(params.n ?? 1)}
            options={caps.outputCounts.map((value) => ({
              value: String(value),
              label: `${value} image${value === 1 ? '' : 's'}`,
            }))}
            onChange={(value) => setParam('n', Number(value))}
          />
          <LabeledSelect
            label="Quality"
            value={params.quality ?? ''}
            options={qualityOptions}
            onChange={(value) =>
              setParam(
                'quality',
                (value || undefined) as ImageParams['quality'],
              )
            }
          />
          <LabeledSelect
            label="Complexity"
            value={params.complexity ?? ''}
            options={[
              { value: '', label: 'Default (High)' },
              ...caps.complexities.map((value) => ({
                value,
                label: labelForValue(value),
              })),
            ]}
            onChange={(value) =>
              setParam(
                'complexity',
                (value || undefined) as ImageParams['complexity'],
              )
            }
          />
          <p className="col-span-full text-[0.75rem] leading-relaxed text-muted">
            Complexity controls planning. Low suits focused edits; high helps
            with dense text and layouts and can take longer.
          </p>
          <SizeControl
            value={params.size}
            outputFormat={params.output_format}
            options={sizeOptions}
            customActive={Boolean(customSize)}
            onChange={(value) =>
              setParam('size', (value || undefined) as ImageParams['size'])
            }
          />
          <LabeledSelect
            label="Format"
            value={params.output_format ?? 'png'}
            options={formatOptions}
            onChange={(value) =>
              setParam(
                'output_format',
                (value || undefined) as ImageParams['output_format'],
              )
            }
          />
          {(params.output_format === 'jpeg' ||
            params.output_format === 'webp') && (
            <NumberInput
              label="Compression"
              value={params.output_compression ?? ''}
              min={0}
              max={100}
              onChange={(value) =>
                setParam(
                  'output_compression',
                  value === '' ? undefined : Number(value),
                )
              }
            />
          )}
          {params.output_format === 'gif' && (
            <>
              <NumberInput
                label="Frames"
                value={params.frame_count ?? 9}
                min={2}
                max={mode === 'edit' ? 16 : 64}
                onChange={(value) =>
                  setParam(
                    'frame_count',
                    value === '' ? undefined : Number(value),
                  )
                }
              />
              <NumberInput
                label="Frame duration (ms)"
                value={params.frame_duration_ms ?? 200}
                min={20}
                max={2000}
                step={10}
                onChange={(value) =>
                  setParam(
                    'frame_duration_ms',
                    value === '' ? undefined : Number(value),
                  )
                }
              />
              <p className="col-span-full text-[0.75rem] leading-relaxed text-muted">
                Describe the motion and loop in your prompt. GIFs appear when
                complete. Timing rounds to 10 ms. Use Auto size or reduce the
                size, frames, or outputs if the animation exceeds model limits.
                {mode === 'edit' &&
                  ' Your source images guide the animation. Masks are not supported.'}
              </p>
            </>
          )}
          {mode === 'generate' && (
            <LabeledSelect
              label="Moderation"
              value={params.moderation ?? ''}
              options={moderationOptions}
              onChange={(value) =>
                setParam(
                  'moderation',
                  (value || undefined) as ImageParams['moderation'],
                )
              }
            />
          )}
          <LabeledSelect
            label="Background"
            className="col-span-full"
            value={params.background ?? ''}
            options={backgroundOptions}
            onChange={(value) =>
              setParam(
                'background',
                (value || undefined) as ImageParams['background'],
              )
            }
          />
          {params.background === 'transparent' && (
            <p className="col-span-full text-[0.75rem] leading-relaxed text-muted">
              Transparent output uses PNG or WebP. For best results, describe an
              isolated subject and avoid asking for a backdrop or scene.
            </p>
          )}
        </div>

        {mode === 'edit' && (
          <div className="border-t border-separator/70 pt-4">
            {hasGifInput && (
              <p className="mb-3 text-xs text-muted">
                GIF inputs use only the first frame. Choose Animated GIF to
                create a new animation; the original motion is not preserved.
              </p>
            )}
            <label
              htmlFor={preserveId}
              className="mb-2 block text-xs font-medium text-muted"
            >
              Preserve list
            </label>
            <Textarea
              id={preserveId}
              value={preserveList}
              disabled={exact}
              aria-describedby={exact ? preserveId + '-help' : undefined}
              onChange={(e) => setPreserveList(e.target.value)}
              placeholder="face, pose, clothing, camera angle, lighting"
              rows={3}
              className="text-xs"
            />
            {exact && (
              <p
                id={preserveId + '-help'}
                className="mt-2 text-xs text-secondary"
              >
                Exact mode sends only your prompt. Include anything you want to
                keep in the prompt.
              </p>
            )}
          </div>
        )}
      </fieldset>
    </details>
  );
});

function SizeControl({
  value,
  outputFormat,
  options,
  customActive,
  onChange,
}: {
  value?: ImageSize;
  outputFormat?: ImageOutputFormat;
  options: Option<string>[];
  customActive: boolean;
  onChange: (value: string) => void;
}) {
  const sizeId = useId();
  const widthId = useId();
  const heightId = useId();
  const errorId = useId();
  const parsed = useMemo(() => parseImageSize(value), [value]);
  const [width, setWidth] = useState(parsed?.width ? String(parsed.width) : '');
  const [height, setHeight] = useState(
    parsed?.height ? String(parsed.height) : '',
  );
  const [error, setError] = useState<string | null>(null);
  const [draftingCustom, setDraftingCustom] = useState(false);

  useEffect(() => {
    if (!parsed) {
      if (!customActive && !draftingCustom) {
        setWidth('');
        setHeight('');
      }
      return;
    }
    setWidth(String(parsed.width));
    setHeight(String(parsed.height));
  }, [customActive, draftingCustom, parsed]);

  const startCustom = () => {
    setDraftingCustom(true);
    if (!width) setWidth(parsed?.width ? String(parsed.width) : '2048');
    if (!height) setHeight(parsed?.height ? String(parsed.height) : '2048');
  };

  const applyCustom = () => {
    const next = `${width}x${height}`;
    const result = validateImageSize(next, undefined, outputFormat);
    if (!result.valid) {
      setError(result.reason ?? 'Invalid size');
      return;
    }
    setError(null);
    setDraftingCustom(false);
    onChange(next);
  };

  return (
    <div className="col-span-full">
      <FieldLabel htmlFor={sizeId}>Size</FieldLabel>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
        <Select
          id={sizeId}
          value={customActive || draftingCustom ? 'custom' : value ?? ''}
          onChange={(e) => {
            setError(null);
            if (e.target.value === 'custom') {
              startCustom();
              return;
            }
            setDraftingCustom(false);
            setWidth('');
            setHeight('');
            onChange(e.target.value);
          }}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          <option value="custom">Custom</option>
        </Select>
        <button
          type="button"
          onClick={startCustom}
          className="h-9 rounded-xl border border-separator/70 bg-control px-3 text-sm text-secondary transition-colors hover:bg-fill/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Custom
        </button>
      </div>
      {(customActive || draftingCustom || width || height) && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-20">
            <FieldLabel htmlFor={widthId}>Width (px)</FieldLabel>
            <input
              id={widthId}
              type="number"
              min={16}
              max={3840}
              step={16}
              value={width}
              onChange={(e) => setWidth(e.target.value)}
              placeholder="Width"
              aria-label="Image width"
              aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined}
              className={fieldClassName}
            />
          </div>
          <div className="min-w-0 flex-1 basis-20">
            <FieldLabel htmlFor={heightId}>Height (px)</FieldLabel>
            <input
              id={heightId}
              type="number"
              min={16}
              max={3840}
              step={16}
              value={height}
              onChange={(e) => setHeight(e.target.value)}
              placeholder="Height"
              aria-label="Image height"
              aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined}
              className={fieldClassName}
            />
          </div>
          <button
            type="button"
            onClick={applyCustom}
            className="min-h-9 rounded-xl bg-action px-3 py-1.5 text-sm font-medium text-on-action transition-colors hover:bg-action-hover"
          >
            Apply
          </button>
        </div>
      )}
      {error && (
        <p id={errorId} role="alert" className="mt-1 text-xs text-primary">
          {error}
        </p>
      )}
    </div>
  );
}

function FieldLabel({
  children,
  htmlFor,
}: {
  children: React.ReactNode;
  htmlFor: string;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className="mb-1 block text-xs font-medium text-muted"
    >
      {children}
    </label>
  );
}

function LabeledSelect({
  label,
  value,
  options,
  onChange,
  className,
}: {
  className?: string;
  label: string;
  value: string;
  options: Option<string>[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className={classNames('min-w-0', className)}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </div>
  );
}

function NumberInput({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number | '';
  min: number;
  max: number;
  step?: number;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={fieldClassName}
      />
    </div>
  );
}

function labelForValue(value: string): string {
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function formatSizeLabel(size: ImageSize): string {
  return size === 'auto' ? 'Auto' : size;
}

const fieldClassName =
  'h-9 w-full min-w-0 rounded-xl border border-separator/70 bg-control px-3 text-base text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus md:text-sm';
