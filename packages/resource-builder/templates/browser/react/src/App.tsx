import { useEffect, useState } from 'react';
import { onCefMessage } from './bridge';

export default function App() {
  const [message, setMessage] = useState('CEF page ready');

  useEffect(() => {
    const onMessage = (text: string) => {
      setMessage(text);
    };
    // The client sends the REDscript result through `mp.events.emitCef`. The
    // bridge is absent under `vite`/`vite preview`, where the starter content
    // stays on screen instead.
    return onCefMessage(onMessage);
  }, []);

  return (
    <div className="hud">
      <h1>__BROWSER_PACKAGE_NAME__</h1>
      <p>{message}</p>
    </div>
  );
}
