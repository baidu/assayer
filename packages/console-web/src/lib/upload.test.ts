import { describe, expect, it } from 'vitest';
import { uploadNote, uploadUrl, withAttachments } from './upload';

describe('upload helpers', () => {
  it('Builds the upload URL per chat or project, with the file name encoded', () => {
    expect(uploadUrl({ issueId: 's1_1203_01' }, 'a b.png')).toBe('/api/decide/s1_1203_01/upload?name=a%20b.png');
    expect(uploadUrl({ projectId: 'p_x' }, '报告.pdf')).toBe(`/api/projects/p_x/upload?name=${encodeURIComponent('报告.pdf')}`);
  });
  it('Explains the name actually saved when renamed', () => {
    expect(uploadNote('a.png', { name: 'a (1).png', renamed: true })).toBe('Saved as a (1).png (a.png already exists)');
    expect(uploadNote('a.png', { name: 'a.png', renamed: false })).toBe('Uploaded a.png');
  });
  it('The attachment note is appended to the message; on its own line when there are only attachments', () => {
    expect(withAttachments('Take a look at this image', ['a.png', 'b.pdf'])).toBe('Take a look at this image\n\nAttachments: a.png, b.pdf (saved in the current directory)');
    expect(withAttachments('  ', ['a.png'])).toBe('Attachments: a.png (saved in the current directory)');
    expect(withAttachments('hi', [])).toBe('hi');
  });
});
