import { useEffect, useState } from 'react';

export default function App() {
  const [message, setMessage] = useState('CEF page ready');

  useEffect(() => {
    const onMessage = (text: string) => {
      setMessage(text);
    };
    // The client sends the REDscript result through `mp.events.emitCef`.
    mp.events.on('gamemode:sendToCef', onMessage);

    return () => {
      mp.events.off('gamemode:sendToCef', onMessage);
    };
  }, []);

  return (
    <div className="hud">
      <h1>__BROWSER_PACKAGE_NAME__</h1>
      <p>{message}</p>
    </div>
  );
}
