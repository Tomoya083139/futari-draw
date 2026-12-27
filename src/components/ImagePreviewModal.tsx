import { useState } from 'react';
import { Check, Download, X } from 'lucide-react';
import { savePngImage } from '../utils/exportImage';
import { sfx } from '../audio/sfx';

interface ImagePreviewModalProps {
  dataUrl: string;
  filename: string;
  title: string;
  onClose: () => void;
}

export function ImagePreviewModal({
  dataUrl,
  filename,
  title,
  onClose,
}: ImagePreviewModalProps) {
  const [savedState, setSavedState] = useState<'idle' | 'saving' | 'done'>('idle');

  const handleSave = async () => {
    sfx.playClick();
    setSavedState('saving');
    try {
      await savePngImage(dataUrl, filename);
      setSavedState('done');
      setTimeout(() => setSavedState('idle'), 2200);
    } catch {
      setSavedState('idle');
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="row-between">
          <strong className="hand-font" style={{ fontSize: '1.08rem' }}>{title}</strong>
          <button
            type="button"
            className="icon-btn"
            aria-label="とじる"
            onClick={() => {
              sfx.playSoftPop();
              onClose();
            }}
          >
            <X size={17} />
          </button>
        </div>

        <img src={dataUrl} alt={title} className="preview-img" />

        <p className="text-muted text-center" style={{ margin: 0 }}>
          画像を長押しでも保存できるよ
        </p>

        <button
          type="button"
          className="btn btn-primary btn-full"
          onClick={handleSave}
          disabled={savedState === 'saving'}
        >
          {savedState === 'done' ? (
            <>
              <Check size={18} /> 保存したよ！
            </>
          ) : (
            <>
              <Download size={18} /> 画像を保存する
            </>
          )}
        </button>
      </div>
    </div>
  );
}
