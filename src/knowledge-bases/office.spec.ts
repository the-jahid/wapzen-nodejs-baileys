import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { ExtractionError, extractText } from './extract';
import { sheetText } from './office';

// Office formats and images as extract.ts reads them. Every input is built
// here: no file a real person wrote is checked in.

describe('sheetText', () => {
  it.each([
    [
      'every row names its columns',
      [
        ['Product', 'Price'],
        ['Tea', '120'],
        ['Coffee', ''],
      ],
      'Sheet: S\nProduct: Tea; Price: 120\nProduct: Coffee',
    ],
    [
      'a title row above the header stays a line',
      [['Price list 2026'], [], ['Item', 'Cost'], ['Cut', '300 Tk']],
      'Sheet: S\nPrice list 2026\nItem: Cut; Cost: 300 Tk',
    ],
    [
      'one column is a plain list',
      [['Dhaka'], ['Chittagong']],
      'Sheet: S\nDhaka\nChittagong',
    ],
    ['a header alone is kept', [['Name', 'Phone']], 'Sheet: S\nName; Phone'],
    [
      'a value under no header keeps its value',
      [
        ['A', '', 'C'],
        ['1', '2', '3'],
      ],
      'Sheet: S\nA: 1; 2; C: 3',
    ],
    [
      'line breaks in a cell are spaces',
      [
        ['Q', 'A'],
        ['Hours?', '9 to 5\nevery day'],
      ],
      'Sheet: S\nQ: Hours?; A: 9 to 5 every day',
    ],
    ['empty', [['', ' ']], ''],
  ])('%s', (_, rows, want) => {
    expect(sheetText('S', rows)).toBe(want);
  });
});

describe('spreadsheets', () => {
  function workbook(bookType: 'xlsx' | 'biff8') {
    const book = XLSX.utils.book_new();
    const prices = XLSX.utils.aoa_to_sheet([
      ['Product', 'Price', 'Launched'],
      ['আমাদের চা', 80.5, 46096],
    ]);
    // 46096 is 2026-03-15 as Excel counts days, in its default date format.
    (prices.C2 as XLSX.CellObject).z = 'm/d/yy';
    XLSX.utils.book_append_sheet(book, prices, 'Prices');
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([
        ['Day', 'Open'],
        ['Friday', 'Closed'],
      ]),
      'Hours',
    );
    return XLSX.write(book, { type: 'buffer', bookType }) as Buffer;
  }

  it.each([
    ['prices.xlsx', 'xlsx'],
    ['prices.xls', 'biff8'],
  ] as const)('reads %s', async (name, bookType) => {
    await expect(extractText(name, workbook(bookType))).resolves.toBe(
      'Sheet: Prices\nProduct: আমাদের চা; Price: 80.5; Launched: 2026-03-15\n\n' +
        'Sheet: Hours\nDay: Friday; Open: Closed',
    );
  });

  it('refuses a file that is not a workbook', async () => {
    await expect(
      extractText('a.xlsx', Buffer.from('not a workbook')),
    ).rejects.toThrow(ExtractionError);
  });
});

describe('presentations', () => {
  const slide = (...shapes: string[]) =>
    `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${shapes.join('')}</p:spTree></p:cSld></p:sld>`;
  const shape = (placeholder: string, ...paragraphs: string[]) =>
    `<p:sp>${placeholder ? `<p:nvSpPr><p:nvPr><p:ph type="${placeholder}"/></p:nvPr></p:nvSpPr>` : ''}<p:txBody>${paragraphs.join('')}</p:txBody></p:sp>`;

  it('reads slides in deck order with their notes, without slide numbers', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      '<Relationships>' +
        '<Relationship Id="rId2" Type="http://x/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId3" Type="http://x/slide" Target="slides/slide2.xml"/>' +
        '</Relationships>',
    );
    // Listed second in the deck, so "Slide 2".
    zip.file(
      'ppt/slides/slide1.xml',
      slide(
        shape('title', '<a:p><a:r><a:t>Delivery</a:t></a:r></a:p>'),
        shape(
          '',
          '<a:p><a:r><a:t>Dhaka: 1 day</a:t></a:r><a:br/><a:r><a:t>Others: 3 days</a:t></a:r></a:p>',
          '<a:p/>',
        ),
        shape('sldNum', '<a:p><a:r><a:t>7</a:t></a:r></a:p>'),
      ),
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="http://x/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    );
    zip.file(
      'ppt/notesSlides/notesSlide1.xml',
      slide(shape('body', '<a:p><a:r><a:t>Cash &amp; card</a:t></a:r></a:p>')),
    );
    zip.file(
      'ppt/slides/slide2.xml',
      slide(shape('', '<a:p><a:r><a:t>Welcome</a:t></a:r></a:p>')),
    );

    const data = await zip.generateAsync({ type: 'nodebuffer' });
    await expect(extractText('deck.pptx', data)).resolves.toBe(
      'Slide 1\nWelcome\n\nSlide 2\nDelivery\nDhaka: 1 day\nOthers: 3 days\nNotes: Cash & card',
    );
  });

  it('refuses a presentation with no slides', async () => {
    const zip = new JSZip();
    zip.file('ppt/presentation.xml', '<p:presentation/>');
    const data = await zip.generateAsync({ type: 'nodebuffer' });
    await expect(extractText('deck.pptx', data)).rejects.toThrow(
      ExtractionError,
    );
  });
});

describe('zip archives', () => {
  it.each(['a.pptx', 'a.docx', 'a.xlsx'])(
    'refuses %s when it would unpack past the limit',
    async (name) => {
      const zip = new JSZip();
      zip.file('ppt/slides/slide1.xml', 'a'.repeat(201 << 20));
      const data = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
      });
      await expect(extractText(name, data)).rejects.toThrow(
        /unpacks to more than 200 MB/,
      );
    },
  );
});

describe('legacy Word', () => {
  it('refuses a file that is not a Word document', async () => {
    await expect(
      extractText('policy.doc', Buffer.from([0xd0, 0xcf])),
    ).rejects.toThrow(/not a readable \.doc document/);
  });
});

describe('images', () => {
  it('asks the reader, naming the image type', async () => {
    const readImage = jest.fn().mockResolvedValue('  Haircut: 300 Tk \r\n');
    await expect(
      extractText('Menu.JPG', Buffer.from('x'), readImage),
    ).resolves.toBe('Haircut: 300 Tk');
    expect(readImage).toHaveBeenCalledWith(Buffer.from('x'), 'image/jpeg');
  });

  it('reports an image with nothing in it as no text', async () => {
    await expect(
      extractText('blank.png', Buffer.from('x'), () => Promise.resolve('')),
    ).rejects.toThrow('no text could be extracted from this file');
  });

  it('passes a failed read on as it is, not as the uploader’s error', async () => {
    const failure = new Error('openai down');
    const read = extractText('a.webp', Buffer.from('x'), () =>
      Promise.reject(failure),
    );
    await expect(read).rejects.toBe(failure);
  });
});
