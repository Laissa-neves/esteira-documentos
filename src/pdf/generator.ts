import PDFDocument from 'pdfkit';

export interface PdfInput {
  issuer: string;
  title: string;
  text: string;
  // número do documento; sem número, o rodapé indica que é uma prévia
  number: number | null;
  generatedAt: Date;
}

const MARGIN = 56;
const HEADER_HEIGHT = 44;
const FOOTER_HEIGHT = 36;

const dateTime = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'America/Sao_Paulo',
});

export function documentCode(number: number): string {
  return `DOC-${String(number).padStart(6, '0')}`;
}

export function generatePdf(input: PdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      bufferPages: true,
      margins: {
        top: MARGIN + HEADER_HEIGHT,
        bottom: MARGIN + FOOTER_HEIGHT,
        left: MARGIN,
        right: MARGIN,
      },
      info: { Title: input.title, Author: input.issuer },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    writeBody(doc, input.text);

    // cabeçalho e rodapé entram no fim, quando o total de páginas já é conhecido
    const { start, count } = doc.bufferedPageRange();
    for (let index = 0; index < count; index += 1) {
      doc.switchToPage(start + index);
      writeHeader(doc, input);
      writeFooter(doc, input, index + 1, count);
    }

    doc.end();
  });
}

function writeBody(doc: PDFKit.PDFDocument, text: string) {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') {
      doc.moveDown(0.6);
    } else if (line.startsWith('# ')) {
      doc.font('Helvetica-Bold').fontSize(14).text(line.slice(2), { align: 'left' });
      doc.moveDown(0.4);
    } else {
      doc.font('Helvetica').fontSize(11).text(line, { align: 'justify', lineGap: 3 });
    }
  }
}

function writeHeader(doc: PDFKit.PDFDocument, input: PdfInput) {
  const width = doc.page.width - MARGIN * 2;
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#1f2933');
  doc.text(input.issuer, MARGIN, MARGIN, { width, lineBreak: false });
  doc.font('Helvetica').fontSize(9).fillColor('#66727f');
  doc.text(input.title, MARGIN, MARGIN + 16, { width, lineBreak: false });
  doc
    .moveTo(MARGIN, MARGIN + 32)
    .lineTo(doc.page.width - MARGIN, MARGIN + 32)
    .strokeColor('#c8d0d8')
    .stroke();
  doc.fillColor('#000000');
}

function writeFooter(doc: PDFKit.PDFDocument, input: PdfInput, page: number, pages: number) {
  const width = doc.page.width - MARGIN * 2;
  const top = doc.page.height - MARGIN - 20;
  const code = input.number === null ? 'Prévia, sem validade' : `Documento ${documentCode(input.number)}`;
  const generated = `Gerado em ${dateTime.format(input.generatedAt).replace(',', '')}`;

  // sem margem inferior, o texto do rodapé não abre uma página nova
  const bottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc
    .moveTo(MARGIN, top - 8)
    .lineTo(doc.page.width - MARGIN, top - 8)
    .strokeColor('#c8d0d8')
    .stroke();
  doc.font('Helvetica').fontSize(9).fillColor('#66727f');
  doc.text(`${code} | ${generated}`, MARGIN, top, { width, lineBreak: false });
  doc.text(`Página ${page} de ${pages}`, MARGIN, top, { width, align: 'right', lineBreak: false });
  doc.fillColor('#000000');
  doc.page.margins.bottom = bottom;
}
