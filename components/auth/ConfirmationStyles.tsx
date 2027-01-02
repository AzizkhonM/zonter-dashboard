/** The look of the pages that ask for an age confirmation. */
export default function ConfirmationStyles() {
  return (
    <style>{`
      .form-container { width: 100%; max-width: 400px; }
      .form-title {
        font-size: 2rem;
        font-weight: 700;
        color: var(--text-white);
        margin-bottom: 6px;
        letter-spacing: -0.5px;
      }
      .form-subtitle {
        font-size: 0.9rem;
        color: var(--text-muted);
        margin-bottom: 28px;
      }
      .form-subtitle strong { color: var(--text-white); overflow-wrap: anywhere; }
      .form { display: flex; flex-direction: column; gap: 12px; }
      .error-msg { font-size: 0.82rem; color: var(--error); padding: 0 2px; }
      .submit-btn, .cancel-btn {
        width: 100%;
        padding: 14px;
        font-size: 0.95rem;
        font-weight: 600;
        border: none;
        border-radius: var(--radius);
        cursor: pointer;
        transition: background 0.2s;
      }
      .submit-btn { background: var(--primary); color: #fff; margin-top: 4px; }
      .submit-btn:hover { background: var(--primary-hover); }
      .cancel-btn {
        background: transparent;
        border: 1.5px solid var(--input-border);
        color: var(--text-primary);
      }
      .submit-btn:disabled, .cancel-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    `}</style>
  );
}
