/**
 * Copies text to the clipboard with graceful degradation and accessibility feedback.
 * 
 * @param text The string to copy.
 * @param statusElement An element that will be updated with user-facing messages and support aria-live announcements.
 * @param successMsg The message to display on success.
 */
export async function copyToClipboard(
  text: string,
  statusElement: HTMLElement,
  successMsg = 'Copied!',
): Promise<void> {
  const originalText = statusElement.textContent;

  const showStatus = (msg: string) => {
    statusElement.textContent = msg;
    setTimeout(() => {
      statusElement.textContent = originalText;
    }, 2000);
  };

  const handleFallback = () => {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();

    try {
      const successful = document.execCommand('copy');
      document.body.removeChild(textArea);
      if (successful) {
        showStatus(successMsg);
      } else {
        throw new Error('execCommand failed');
      }
    } catch (err) {
      document.body.removeChild(textArea);
      showStatus('Manual copy: Ctrl+C / ⌘C');
    }
  };

  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showStatus(successMsg);
    } else {
      handleFallback();
    }
  } catch (err) {
    handleFallback();
  }
}