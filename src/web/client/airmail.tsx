export function Airmail({ delivered = false }: { delivered?: boolean }) {
  return (
    <svg class="airmail" viewBox="0 0 440 230" preserveAspectRatio="xMaxYMax meet" aria-hidden="true" fill="none" stroke-linejoin="round" stroke-linecap="round">
      <circle cx="326" cy="86" r="60" fill="var(--sun)" />
      <circle cx="302" cy="65" r="51" fill="var(--night)" />
      <path fill="light-dark(transparent, #fff2c4)" d="m374 9 2 6 5 2-5 1-2 6-2-6-5-1 5-2zm-94 10 1 4 4 1-4 1-1 4-1-4-4-1 4-1zm-156 1 2 5 4 1-4 1-2 5-1-5-5-1 5-1z" />
      <g fill="var(--cloud)">
        <path d="M233 52q0-7 12-7 6-11 17-6 12-24 30-2 19-5 24 10 24-1 24 5zM233 57h45l-12 2h-33zM352 27q3-5 12-4 8-13 23-6 16-27 41-12l12 4v18z" />
        <path d="M56 85q8-11 20-9 9-24 27-15 6-10 18-6 10 3 12 13 12-1 15 7 21 0 22 10zM92 90h64l-32 2H89zM361 97q0-5 9-6 6-11 20-7 14-28 37-7l13-4v24z" />
      </g>
      <g stroke="var(--far)" stroke-width="1.5">
        <path d="m307 86 8 2 5 4q1-6 9-9m-31 14 6 3 4-5m34-24q5-1 10 5 2-4 11-6" />
      </g>
      <path fill="var(--mist)" d="M0 144l70-34 11 3 16-11 25 13 14-2 18 8 10-3 25 8 12-4 19 4 33-17 9 2 10-6 27 10 31-5 22 6 54-8 34 9v48H0z" />
      <path fill="var(--far)" d="m22 153 65-23 15 1 21-8 19 6 32-1 22 11 48-5 22-9 22-1 12-6 36 9 17-4 23 3 12-7 33-8 19 6v46H22z" />
      <path fill="var(--water)" d="M0 151h440v79H0z" />
      <path fill="var(--cloud)" d="M0 151h314l-37 2h-96l-70 2H0zm106 25h103l-31 2h-42zm20 9h57l-11 2h-50zm31 25h68l-11 2h-43zm60-47h42l-10 2h-37z" />
      <path stroke="var(--far)" stroke-width="1.7" d="M40 164h50m6 0h35m35 4h88m-150 26h112m5 0h15m-64 10h79m-28 14h59m-27-35h26m-97-24h20" />
      <path fill="var(--coast)" d="m0 124 60-13 45 25 34 2 27 11-42 2-13 4H0z" />
      <path fill="var(--bank)" d="m228 167 12-5 25-2 11-10 22-7 12-10 25-3 33 8 25-1 47-17v47z" />
      <path fill="var(--coast)" d="m267 160 18-4 27-16 24-3 19 3 41-1 44-8v35l-53 18-45-4-9-6-41-4-43-2z" />
      <path fill="var(--sand)" d="m268 160 30-14 13-10 21-4 32 4 47-4 4 6-58 10-35-3-17 8z" />
      <g transform="translate(347 101)" stroke="#233454" stroke-width="1.6">
        <path fill="#fff4cb" d="M-7-2 7-2 13 37H-12z" />
        <path fill="#fc7139" stroke="none" d="m-8 4 15 5 2 11-18-6zm-2 20 20 6 1 6H-11z" />
        <path fill="#283959" stroke="none" d="M2 29h5v7H2zm-5-16h3v5h-3z" />
        <path fill="#ffcf69" d="M-7-12H7v10H-7z" />
        <path fill="#fb7132" d="m-10-12 10-8 10 8z" />
        <path d="M0-24v5m-10 13v5h20v-5m-13-6v8m6-8v8" />
        <path fill="#fff3cc" d="M-35 25h20l4 5v9h-24z" />
        <path fill="#f26b33" d="m-38 30 6-9h16l7 9z" />
        <path d="M-30 33v2m6-2v4m6-4v2" />
      </g>
      <g fill="var(--coast)">
        {[377, 390, 398, 418, 427, 438].map((x, i) => (
          <path key={x} transform={`translate(${x} 144) scale(${[0.55, 0.87, 0.65, 1.36, 1, 1.58][i]})`} d="m0-40-6 17h3l-7 12h4l-6 10h24L6-11h4L3-23h3z" />
        ))}
      </g>
      <path fill="var(--deep)" d="m252 216 26-9 34 1 23-14 11 2 10-9 21-4 10-17 25-9 28-20v93H130l29-6 36-1 12-6z" />
      <path fill="var(--coast)" d="m335 214 36-16 18-3 16-13 20-4 15-10v62H287z" />
      <path stroke="var(--water)" stroke-width="1.6" d="M274 175h37m-39 3h22m72 34 22-6 11-1m-79 16 21-4 5-3m14-51-13-2-6 1m-26 36 9-2" />
      <g transform="translate(132 162)">
        <path fill="var(--deep)" d="M-9 1h24l-4 4H-5z" />
        <path fill="#fff9e9" d="M3-21V0H-8zm2 6 7 14H5z" />
      </g>
      {delivered ? (
        <g transform="translate(192 60) rotate(-11)" stroke="#1a2948" stroke-width="2.2">
          <rect x="-57" y="-33" width="114" height="69" rx="4" fill="#fff5d6" />
          <path d="m-55 34 49-38q6-4 12 0l49 38" fill="#ffc773" />
          <path fill="#fff7e0" d="m-56-31 49 40q7 6 14 0l49-40" />
          <circle r="18" cx="0" cy="11" fill="#ff853d" />
          <path stroke-width="4" d="m-9 10 6 6L9 5" />
          <path d="m-81-17h15m-33 12h29m-17 12h20" stroke="var(--far)" />
        </g>
      ) : (
        <>
          <path d="M12 45c66 0 97 90 130 36 18-30-38-16-9 1q14 9 46-5" stroke="light-dark(#335686, #aec9f4)" stroke-width="2" stroke-dasharray="4 6" />
          <g transform="translate(211 63) rotate(-12)" stroke="#1a2948" stroke-width="2.2">
            <path fill="#f87530" d="M0-7-35-36l25-1 40 23-4 10z" />
            <path fill="#ffad45" d="m-51 5-12-30 10 1 20 20 38-2 9-11 23 1 12 10 10 2 1 16-30 6-36-2-38-7z" />
            <path fill="#1d365c" d="M10-6l6-9h9v9zm20 0v-9h6l10 9z" />
            <path fill="#ed6727" stroke="none" d="m-42 5 88 1 12-2v7l-31 6-33-2z" />
            <path fill="#fff7df" d="M-41-2h16V9h-16z" stroke-width="1.4" />
            <path d="m-41-2 8 6 8-6" stroke-width="1.3" />
            <path fill="#f5752d" d="m-46 3-22 5 5 4 28-5zm54-2-43 28 29 1L35 2z" />
            <path stroke="#fff0ca" stroke-width="3" d="m-21 26 33-21" />
            <path fill="#284464" d="M48-5h9q8 8 1 18H48z" />
            <path d="M64-15v36M21 18l10 8 6-9" />
            <ellipse cx="64" cy="4" rx="4" ry="24" stroke-width="1" opacity=".46" />
            <circle cx="64" cy="4" r="3" fill="#ffad45" />
            <circle cx="31" cy="26" r="5" fill="#1b2e51" />
            <circle cx="31" cy="26" r="2" stroke="none" fill="#ffebca" />
          </g>
        </>
      )}
    </svg>
  );
}
