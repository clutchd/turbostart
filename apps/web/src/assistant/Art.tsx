function Spark({ x, y, size = 10 }: { x: number; y: number; size?: number }) {
  return (
    <path
      transform={`translate(${x} ${y}) scale(${size / 10})`}
      fill="#fffef4"
      stroke="none"
      d="M0-13 Q1-2 10 0Q1 1 0 13Q-1 1-10 0Q-1-2 0-13"
    />
  );
}

export function Bag() {
  return (
    <svg
      className="ea-art"
      aria-hidden="true"
      viewBox="0 0 300 260"
      fill="none"
      stroke="#272220"
      strokeWidth="3.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse cx="153" cy="230" rx="122" ry="12" fill="#915305" opacity=".13" stroke="none" />
      <Spark x={64} y={47} size={14} />
      <Spark x={45} y={62} size={6} />
      <Spark x={257} y={125} size={10} />
      <g transform="rotate(6 151 174)">
        <path d="M81 111 95 87h114l17 21-8 105-126 3Z" fill="#b56b37" />
        <path
          fill="#508549"
          d="M179 123c2-11-20-66 4-71 15-3 14 20 17 20 0-10 5-42 24-37 23 7-7 50-4 51 5-3 29-34 40-15 10 16-28 39-62 57Z"
        />
        <path d="M192 117q14-19 27-60m-21 51 42-26m-44 26-10-36" strokeWidth="2.6" />
        <g transform="rotate(-24 102 102)">
          <rect x="73" y="13" width="50" height="155" rx="25" fill="#f19c41" />
          <path d="M92 19c-12 7-13 14-13 31m1 10v7" stroke="#ffd785" strokeWidth="6" />
          <path
            d="M122 41q-24 9-24 19m24 7q-24 9-24 19m24 7q-24 9-24 19"
            stroke="#663715"
            strokeWidth="4.5"
          />
        </g>
        <path fill="#f8f5e9" d="m127 106-3-48 18-13 29-3 13 18 5 51Z" />
        <path fill="#82bafa" d="m124 58 17-13 9 16 4 59-26-8Z" />
        <path d="m124 58 26 3 34-1M141 45l-1-8 31-3v8z" fill="#fffbea" />
        <path d="M157 73h18" stroke="#4575ad" strokeWidth="6" />
        <path d="M139 111c-5-23 9-37 28-28 23-13 43 7 32 33l-14 16h-33z" fill="#eb5b46" />
        <path d="M166 88q2-13-6-19" />
        <path d="M167 81q4-22 24-16-6 16-24 16Z" fill="#8ab948" />
        <path d="M149 98q1-5 5-6" stroke="#ffb9a7" strokeWidth="4" />
        <path fill="#dda460" d="M78 105l22 10 16-4 10 84-16 35-23-15Z" />
        <path
          fill="#efbe79"
          d="m103 111 13-5 11 5 12-5 12 5 13-5 13 5 13-5 12 5 12-5 12 5-6 112q-1 7-7 7H110Z"
        />
        <path d="m87 215 12-11 11 26M97 135l2 69" stroke="#85502a" strokeWidth="2.2" />
        <path d="M130 127c-3 60 67 64 69 0" stroke="#2c211b" strokeWidth="10" />
        <path d="M130 127c-3 60 67 64 69 0" stroke="#fff4d5" strokeWidth="5" />
        <path d="M150 187v6m27-6v6" strokeWidth="6" />
        <path d="M156 198q7 9 15 0" />
        <path d="M138 196h4m44 0h4" strokeWidth="5" stroke="#e58753" />
      </g>
      <path
        d="M68 221c-27 13-52-20-35-44 5-7 16-8 25-4 6-4 18-5 24 2 18 18 3 48-14 46Z"
        fill="#eb5948"
      />
      <path d="M57 177q1-12-9-20" />
      <path d="M56 169q-2-21 22-18-1 15-22 18Z" fill="#85ac46" />
      <path d="M41 190q0-5 5-8" stroke="#ffe3c9" strokeWidth="5" />
      <path d="M32 108l-10-4m14-7-4-8m213 90 10-8m-6 18 13-2" strokeWidth="3" />
    </svg>
  );
}

export function Letters() {
  return (
    <svg
      className="ea-art"
      aria-hidden="true"
      viewBox="0 0 300 260"
      fill="none"
      stroke="#272235"
      strokeWidth="3.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse cx="152" cy="227" rx="113" ry="12" stroke="none" fill="#6946a1" opacity=".13" />
      <Spark x={64} y={56} size={14} />
      <Spark x={83} y={40} size={6} />
      <Spark x={262} y={97} size={13} />
      <Spark x={235} y={202} size={11} />
      <g transform="rotate(-10 150 138)">
        <path d="M59 110 137 34q12-11 24 0l79 76v90q0 14-13 14H71q-12 0-12-14Z" fill="#ab87ee" />
        <path d="M59 110 142 49q8-7 16 0l82 61-90 79Z" stroke="none" fill="#7551bf" />
        <g transform="rotate(17 161 100)">
          <rect x="98" y="48" width="124" height="130" rx="7" fill="#f7b7bc" />
          <path d="M111 65h91m-91 14h91" strokeWidth="2.6" />
        </g>
        <g transform="rotate(-3 150 112)">
          <rect x="82" y="41" width="126" height="141" rx="7" fill="#fffdf6" />
          <path d="M99 64h46m-46 15h82m-82 16h64" strokeWidth="4" />
          <path d="M111 119v5m24-5v5" strokeWidth="6" />
          <path d="M118 128q5 6 11 0" />
        </g>
        <path d="M59 110 151 174l89-64v93q0 11-13 11H71q-12 0-12-13Z" fill="#bb9bfa" />
        <path d="m61 209 76-53q12-8 25 0l76 53q-3 6-11 6H71q-7 0-10-6Z" fill="#d6bfff" />
        <path d="M85 201h33" stroke="#f6eeff" strokeWidth="5" />
      </g>
      <g transform="rotate(10 211 63)">
        <circle cx="211" cy="63" r="35" fill="#8656ed" />
        <path d="m195 64 11 11 21-24" stroke="#fffdf8" strokeWidth="8" />
      </g>
      <path d="M43 112 26 108m22-9-11-12m2 43-17 3m227 11 13-9m-9 23 18 1" />
      <path d="M43 175q-15 12-11 26t19 13" strokeDasharray="4 7" strokeWidth="2.5" />
    </svg>
  );
}
