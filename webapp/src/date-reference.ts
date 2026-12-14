import { dateMentions as matchDates } from '../../cli/src/core/date-reference';
export { DATE_URL_PREFIX, dateHandle, dateTimeAttribute, localDateStamp, parseDateHandle, type DateReference } from '../../cli/src/core/date-reference';

export function dateMentions(text: string) {
  return matchDates(text).map(mention => ({ ...mention, url: text.slice(mention.index, mention.index + mention.length) }));
}
