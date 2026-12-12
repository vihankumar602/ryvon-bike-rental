import React from 'react';

const DOCUMENT_SYMBOLS = {
  AADHAAR_CARD: {
    src: '/assets/documents/aadhaar-symbol.jpg',
    alt: 'Aadhaar Card symbol',
  },
  PASSPORT: {
    src: '/assets/documents/passport-symbol.jpg',
    alt: 'International Passport symbol',
  },
  DRIVING_LICENCE_FRONT: {
    src: '/assets/documents/driving-licence-symbol.png',
    alt: 'Driving Licence symbol',
  },
  FOREIGN_DRIVING_LICENCE: {
    src: '/assets/documents/driving-licence-symbol.png',
    alt: 'Driving Licence symbol',
  },
};

export default function SampleDocumentCard({ documentKind }) {
  const symbol = DOCUMENT_SYMBOLS[documentKind] || DOCUMENT_SYMBOLS.DRIVING_LICENCE_FRONT;

  return (
    <div className="doc-mini-thumb">
      <img
        src={symbol.src}
        alt={symbol.alt}
        className="doc-mini-thumb-img"
      />
    </div>
  );
}
