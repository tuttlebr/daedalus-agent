import { getImageModelCapabilities } from '@/utils/app/imageModelCapabilities';

import type { GalleryImage } from '@/state/imagePanelStore';

export function ImagePromptDetail({ image }: { image: GalleryImage }) {
  const { params } = image;
  const caps = getImageModelCapabilities(image.model);
  const settings = [
    ['Model', caps.model === image.model ? caps.label : image.model],
    ['Outputs', params.n],
    ['Size', params.size?.replace('x', ' × ')],
    ['Format', params.output_format?.toUpperCase()],
    ['Quality', params.quality],
    ['Complexity', params.complexity],
    ['Background', params.background],
    ['Compression', params.output_compression],
    ['Frames', params.frame_count],
    [
      'Frame duration',
      params.frame_duration_ms && `${params.frame_duration_ms} ms`,
    ],
    ['Input fidelity', params.input_fidelity],
    ['Moderation', params.moderation],
  ] as const;
  const summary =
    'min-h-11 cursor-pointer rounded-lg py-3 font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
  return (
    <div className="my-3 text-sm text-secondary [overflow-wrap:anywhere]">
      <p className="whitespace-pre-wrap">
        {image.imageContext?.originalPrompt ?? image.prompt}
      </p>
      {image.imageContext?.warning && (
        <p role="status" className="mt-2 text-sm text-primary">
          {image.imageContext.warning}
        </p>
      )}
      <details className="mt-2">
        <summary className={summary}>Prompt used</summary>
        <p className="whitespace-pre-wrap">
          {image.imageContext?.prompt ?? image.prompt}
        </p>
      </details>
      <details>
        <summary className={summary}>Image settings</summary>
        <dl className="divide-y divide-separator">
          {settings.map(
            ([name, value]) =>
              value != null && (
                <div
                  key={name}
                  className="flex flex-wrap justify-between gap-x-3 py-2"
                >
                  <dt>{name}</dt>
                  <dd className="text-primary first-letter:uppercase">
                    {value}
                  </dd>
                </div>
              ),
          )}
        </dl>
      </details>
    </div>
  );
}
