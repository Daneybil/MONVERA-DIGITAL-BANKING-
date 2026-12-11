/**
 * MONVERA DIGITAL BANKING - MULTILINGUAL TRANSLATION SERVICE
 *
 * Priority Language Detection:
 * 1. Saved preference in localStorage ('monvera_language_preference')
 * 2. Turkish prioritization for visitors from Turkey (timeZone: Istanbul/Turkey or tr browser locale)
 * 3. Browser language (navigator.languages / navigator.language)
 * 4. Fallback to English ('en')
 *
 * Supports all 249 languages verified against Google Website Translator Element
 * (translate-pa.googleapis.com/v1/supportedLanguages?client=te), full RTL handling
 * for Arabic, Hebrew, Persian, Urdu, and other RTL scripts, financial data protection,
 * and graceful fallback when Google Translate loads slowly or is blocked.
 */

export interface SupportedLanguage {
  code: string;
  name: string;
  nativeName: string;
  flag: string;
  dir: 'ltr' | 'rtl';
  aliases?: string[];
}

export const SUPPORTED_LANGUAGES: SupportedLanguage[] = [
  // Core 10 Monvera languages (preserved)
  { code: 'en', name: 'English', nativeName: 'English', flag: '🇺🇸', dir: 'ltr', aliases: ['en-us', 'en-gb'] },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', flag: '🇹🇷', dir: 'ltr', aliases: ['turkce'] },
  { code: 'fr', name: 'French', nativeName: 'Français', flag: '🇫🇷', dir: 'ltr', aliases: ['francais'] },
  { code: 'es', name: 'Spanish', nativeName: 'Español', flag: '🇪🇸', dir: 'ltr', aliases: ['espanol', 'castilian'] },
  { code: 'de', name: 'German', nativeName: 'Deutsch', flag: '🇩🇪', dir: 'ltr' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', flag: '🇸🇦', dir: 'rtl', aliases: ['al-arabiyya'] },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', flag: '🇵🇹', dir: 'ltr', aliases: ['pt-br', 'brazil', 'portugues'] },
  { code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '简体中文', flag: '🇨🇳', dir: 'ltr', aliases: ['zh', 'zh-hans', 'chinese', 'mandarin'] },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', flag: '🇷🇺', dir: 'ltr', aliases: ['russkiy'] },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', flag: '🇮🇳', dir: 'ltr' },

  // Expanded Google Website Translator verified catalogue (A-Z)
  { code: 'ab', name: 'Abkhaz', nativeName: 'Аԥсшәа', flag: '🌐', dir: 'ltr' },
  { code: 'ace', name: 'Acehnese', nativeName: 'Bahsa Acèh', flag: '🇮🇩', dir: 'ltr' },
  { code: 'ach', name: 'Acholi', nativeName: 'Lwo', flag: '🇺🇬', dir: 'ltr' },
  { code: 'aa', name: 'Afar', nativeName: 'Qafaraf', flag: '🇪🇹', dir: 'ltr' },
  { code: 'af', name: 'Afrikaans', nativeName: 'Afrikaans', flag: '🇿🇦', dir: 'ltr' },
  { code: 'sq', name: 'Albanian', nativeName: 'Shqip', flag: '🇦🇱', dir: 'ltr' },
  { code: 'alz', name: 'Alur', nativeName: 'Alur', flag: '🇺🇬', dir: 'ltr' },
  { code: 'am', name: 'Amharic', nativeName: 'አማርኛ', flag: '🇪🇹', dir: 'ltr' },
  { code: 'hy', name: 'Armenian', nativeName: 'Հայերեն', flag: '🇦🇲', dir: 'ltr', aliases: ['hayeren'] },
  { code: 'as', name: 'Assamese', nativeName: 'অসমীয়া', flag: '🇮🇳', dir: 'ltr' },
  { code: 'av', name: 'Avar', nativeName: 'Авар мацӀ', flag: '🇷🇺', dir: 'ltr' },
  { code: 'awa', name: 'Awadhi', nativeName: 'अवधी', flag: '🇮🇳', dir: 'ltr' },
  { code: 'ay', name: 'Aymara', nativeName: 'Aymar aru', flag: '🇧🇴', dir: 'ltr' },
  { code: 'az', name: 'Azerbaijani', nativeName: 'Azərbaycan', flag: '🇦🇿', dir: 'ltr', aliases: ['azeri'] },
  { code: 'ban', name: 'Balinese', nativeName: 'Basa Bali', flag: '🇮🇩', dir: 'ltr' },
  { code: 'bal', name: 'Baluchi', nativeName: 'بلوچی', flag: '🇵🇰', dir: 'rtl', aliases: ['balochi'] },
  { code: 'bm', name: 'Bambara', nativeName: 'Bamanankan', flag: '🇲🇱', dir: 'ltr' },
  { code: 'bci', name: 'Baoulé', nativeName: 'Wawle', flag: '🇨🇮', dir: 'ltr', aliases: ['baoule'] },
  { code: 'ba', name: 'Bashkir', nativeName: 'Башҡортса', flag: '🇷🇺', dir: 'ltr' },
  { code: 'eu', name: 'Basque', nativeName: 'Euskara', flag: '🇪🇸', dir: 'ltr' },
  { code: 'btx', name: 'Batak Karo', nativeName: 'Cakap Karo', flag: '🇮🇩', dir: 'ltr' },
  { code: 'bts', name: 'Batak Simalungun', nativeName: 'Sahap Simalungun', flag: '🇮🇩', dir: 'ltr' },
  { code: 'bbc', name: 'Batak Toba', nativeName: 'Hata Batak Toba', flag: '🇮🇩', dir: 'ltr' },
  { code: 'be', name: 'Belarusian', nativeName: 'Беларуская', flag: '🇧🇾', dir: 'ltr' },
  { code: 'bem', name: 'Bemba', nativeName: 'Ichibemba', flag: '🇿🇲', dir: 'ltr' },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা', flag: '🇧🇩', dir: 'ltr', aliases: ['bangla'] },
  { code: 'bew', name: 'Betawi', nativeName: 'Basa Betawi', flag: '🇮🇩', dir: 'ltr' },
  { code: 'bho', name: 'Bhojpuri', nativeName: 'भोजपुरी', flag: '🇮🇳', dir: 'ltr' },
  { code: 'bik', name: 'Bikol', nativeName: 'Bikol', flag: '🇵🇭', dir: 'ltr' },
  { code: 'bs', name: 'Bosnian', nativeName: 'Bosanski', flag: '🇧🇦', dir: 'ltr' },
  { code: 'br', name: 'Breton', nativeName: 'Brezhoneg', flag: '🇫🇷', dir: 'ltr' },
  { code: 'bg', name: 'Bulgarian', nativeName: 'Български', flag: '🇧🇬', dir: 'ltr', aliases: ['bulgarski'] },
  { code: 'bua', name: 'Buryat', nativeName: 'Буряад хэлэн', flag: '🇷🇺', dir: 'ltr' },
  { code: 'yue', name: 'Cantonese', nativeName: '粵語', flag: '🇭🇰', dir: 'ltr', aliases: ['zh-yue'] },
  { code: 'ca', name: 'Catalan', nativeName: 'Català', flag: '🇪🇸', dir: 'ltr' },
  { code: 'ceb', name: 'Cebuano', nativeName: 'Sinugboanon', flag: '🇵🇭', dir: 'ltr', aliases: ['bisaya'] },
  { code: 'ch', name: 'Chamorro', nativeName: 'Finuʼ Chamorro', flag: '🇬🇺', dir: 'ltr' },
  { code: 'ce', name: 'Chechen', nativeName: 'Нохчийн мотт', flag: '🇷🇺', dir: 'ltr' },
  { code: 'ny', name: 'Chichewa', nativeName: 'Chichewa', flag: '🇲🇼', dir: 'ltr', aliases: ['nyanja'] },
  { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '繁體中文', flag: '🇹🇼', dir: 'ltr', aliases: ['zh-hant', 'zh-hk', 'zh-mo', 'taiwanese'] },
  { code: 'chk', name: 'Chuukese', nativeName: 'Fosun Chuuk', flag: '🇫🇲', dir: 'ltr' },
  { code: 'cv', name: 'Chuvash', nativeName: 'Чӑвашла', flag: '🇷🇺', dir: 'ltr' },
  { code: 'co', name: 'Corsican', nativeName: 'Corsu', flag: '🇫🇷', dir: 'ltr' },
  { code: 'crh', name: 'Crimean Tatar (Cyrillic)', nativeName: 'Къырымтатарджа', flag: '🇺🇦', dir: 'ltr' },
  { code: 'crh-Latn', name: 'Crimean Tatar (Latin)', nativeName: 'Qırımtatarca', flag: '🇺🇦', dir: 'ltr' },
  { code: 'hr', name: 'Croatian', nativeName: 'Hrvatski', flag: '🇭🇷', dir: 'ltr' },
  { code: 'cs', name: 'Czech', nativeName: 'Čeština', flag: '🇨🇿', dir: 'ltr', aliases: ['cestina'] },
  { code: 'da', name: 'Danish', nativeName: 'Dansk', flag: '🇩🇰', dir: 'ltr' },
  { code: 'fa-AF', name: 'Dari', nativeName: 'دری', flag: '🇦🇫', dir: 'rtl', aliases: ['prs'] },
  { code: 'dv', name: 'Dhivehi', nativeName: 'ދިވެހި', flag: '🇲🇻', dir: 'rtl', aliases: ['maldivian'] },
  { code: 'din', name: 'Dinka', nativeName: 'Thuɔŋjäŋ', flag: '🇸🇸', dir: 'ltr' },
  { code: 'doi', name: 'Dogri', nativeName: 'डोगरी', flag: '🇮🇳', dir: 'ltr' },
  { code: 'dov', name: 'Dombe', nativeName: 'Dombe', flag: '🇿🇼', dir: 'ltr' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', flag: '🇳🇱', dir: 'ltr', aliases: ['flemish'] },
  { code: 'dyu', name: 'Dyula', nativeName: 'Julakan', flag: '🇧🇫', dir: 'ltr', aliases: ['jula'] },
  { code: 'dz', name: 'Dzongkha', nativeName: 'རྫོང་ཁ', flag: '🇧🇹', dir: 'ltr' },
  { code: 'eo', name: 'Esperanto', nativeName: 'Esperanto', flag: '🌐', dir: 'ltr' },
  { code: 'et', name: 'Estonian', nativeName: 'Eesti', flag: '🇪🇪', dir: 'ltr' },
  { code: 'ee', name: 'Ewe', nativeName: 'Eʋegbe', flag: '🇬🇭', dir: 'ltr' },
  { code: 'fo', name: 'Faroese', nativeName: 'Føroyskt', flag: '🇫🇴', dir: 'ltr' },
  { code: 'fj', name: 'Fijian', nativeName: 'Vosa Vakaviti', flag: '🇫🇯', dir: 'ltr' },
  { code: 'tl', name: 'Filipino', nativeName: 'Filipino / Tagalog', flag: '🇵🇭', dir: 'ltr', aliases: ['fil', 'tagalog'] },
  { code: 'fi', name: 'Finnish', nativeName: 'Suomi', flag: '🇫🇮', dir: 'ltr' },
  { code: 'fon', name: 'Fon', nativeName: 'Fɔngbè', flag: '🇧🇯', dir: 'ltr' },
  { code: 'fr-CA', name: 'French (Canada)', nativeName: 'Français (Canada)', flag: '🇨🇦', dir: 'ltr', aliases: ['quebecois'] },
  { code: 'fy', name: 'Frisian', nativeName: 'Frysk', flag: '🇳🇱', dir: 'ltr' },
  { code: 'fur', name: 'Friulian', nativeName: 'Furlan', flag: '🇮🇹', dir: 'ltr' },
  { code: 'ff', name: 'Fulani', nativeName: 'Fulfulde / Pulaar', flag: '🇸🇳', dir: 'ltr', aliases: ['fulah', 'pulaar', 'fub'] },
  { code: 'gaa', name: 'Ga', nativeName: 'Gã', flag: '🇬🇭', dir: 'ltr' },
  { code: 'gl', name: 'Galician', nativeName: 'Galego', flag: '🇪🇸', dir: 'ltr' },
  { code: 'ka', name: 'Georgian', nativeName: 'ქართული', flag: '🇬🇪', dir: 'ltr', aliases: ['kartuli'] },
  { code: 'el', name: 'Greek', nativeName: 'Ελληνικά', flag: '🇬🇷', dir: 'ltr', aliases: ['ellinika'] },
  { code: 'gn', name: 'Guarani', nativeName: 'Avañeʼẽ', flag: '🇵🇾', dir: 'ltr' },
  { code: 'gu', name: 'Gujarati', nativeName: 'ગુજરાતી', flag: '🇮🇳', dir: 'ltr' },
  { code: 'ht', name: 'Haitian Creole', nativeName: 'Kreyòl ayisyen', flag: '🇭🇹', dir: 'ltr' },
  { code: 'cnh', name: 'Hakha Chin', nativeName: 'Laiholh', flag: '🇲🇲', dir: 'ltr' },
  { code: 'ha', name: 'Hausa', nativeName: 'Hausa', flag: '🇳🇬', dir: 'ltr' },
  { code: 'haw', name: 'Hawaiian', nativeName: 'ʻŌlelo Hawaiʻi', flag: '🇺🇸', dir: 'ltr' },
  { code: 'iw', name: 'Hebrew', nativeName: 'עברית', flag: '🇮🇱', dir: 'rtl', aliases: ['he', 'ivrit'] },
  { code: 'hil', name: 'Hiligaynon', nativeName: 'Hiligaynon', flag: '🇵🇭', dir: 'ltr', aliases: ['ilonggo'] },
  { code: 'hmn', name: 'Hmong', nativeName: 'Hmoob', flag: '🌐', dir: 'ltr' },
  { code: 'hu', name: 'Hungarian', nativeName: 'Magyar', flag: '🇭🇺', dir: 'ltr' },
  { code: 'hrx', name: 'Hunsrik', nativeName: 'Hunsrik', flag: '🇧🇷', dir: 'ltr' },
  { code: 'iba', name: 'Iban', nativeName: 'Jaku Iban', flag: '🇲🇾', dir: 'ltr' },
  { code: 'is', name: 'Icelandic', nativeName: 'Íslenska', flag: '🇮🇸', dir: 'ltr', aliases: ['islenska'] },
  { code: 'ig', name: 'Igbo', nativeName: 'Asụsụ Igbo', flag: '🇳🇬', dir: 'ltr' },
  { code: 'ilo', name: 'Ilocano', nativeName: 'Ilokano', flag: '🇵🇭', dir: 'ltr' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', flag: '🇮🇩', dir: 'ltr', aliases: ['in'] },
  { code: 'iu-Latn', name: 'Inuktut (Latin)', nativeName: 'Inuktitut (Latin)', flag: '🇨🇦', dir: 'ltr' },
  { code: 'iu', name: 'Inuktut (Syllabics)', nativeName: 'ᐃᓄᒃᑎᑐᑦ', flag: '🇨🇦', dir: 'ltr', aliases: ['inuktitut'] },
  { code: 'ga', name: 'Irish', nativeName: 'Gaeilge', flag: '🇮🇪', dir: 'ltr' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', flag: '🇮🇹', dir: 'ltr' },
  { code: 'jam', name: 'Jamaican Patois', nativeName: 'Jumiekan Kryuol', flag: '🇯🇲', dir: 'ltr' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', flag: '🇯🇵', dir: 'ltr', aliases: ['nihongo'] },
  { code: 'jw', name: 'Javanese', nativeName: 'Basa Jawa', flag: '🇮🇩', dir: 'ltr', aliases: ['jv'] },
  { code: 'kac', name: 'Jingpo', nativeName: 'Jingpho', flag: '🇲🇲', dir: 'ltr', aliases: ['kachin'] },
  { code: 'kl', name: 'Kalaallisut', nativeName: 'Kalaallisut', flag: '🇬🇱', dir: 'ltr', aliases: ['greenlandic'] },
  { code: 'kn', name: 'Kannada', nativeName: 'ಕನ್ನಡ', flag: '🇮🇳', dir: 'ltr' },
  { code: 'kr', name: 'Kanuri', nativeName: 'Kanuri', flag: '🇳🇬', dir: 'ltr' },
  { code: 'pam', name: 'Kapampangan', nativeName: 'Kapampangan', flag: '🇵🇭', dir: 'ltr' },
  { code: 'kk', name: 'Kazakh', nativeName: 'Қазақ тілі', flag: '🇰🇿', dir: 'ltr' },
  { code: 'kha', name: 'Khasi', nativeName: 'Ka Ktien Khasi', flag: '🇮🇳', dir: 'ltr' },
  { code: 'km', name: 'Khmer', nativeName: 'ខ្មែរ', flag: '🇰🇭', dir: 'ltr', aliases: ['cambodian'] },
  { code: 'cgg', name: 'Kiga', nativeName: 'Rukiga', flag: '🇺🇬', dir: 'ltr' },
  { code: 'kg', name: 'Kikongo', nativeName: 'Kikongo', flag: '🇨🇩', dir: 'ltr', aliases: ['kongo'] },
  { code: 'rw', name: 'Kinyarwanda', nativeName: 'Ikinyarwanda', flag: '🇷🇼', dir: 'ltr' },
  { code: 'ktu', name: 'Kituba', nativeName: 'Kituba', flag: '🇨🇩', dir: 'ltr' },
  { code: 'trp', name: 'Kokborok', nativeName: 'Kokborok', flag: '🇮🇳', dir: 'ltr' },
  { code: 'kv', name: 'Komi', nativeName: 'Коми кыв', flag: '🇷🇺', dir: 'ltr' },
  { code: 'gom', name: 'Konkani', nativeName: 'कोंकणी', flag: '🇮🇳', dir: 'ltr', aliases: ['kok'] },
  { code: 'ko', name: 'Korean', nativeName: '한국어', flag: '🇰🇷', dir: 'ltr', aliases: ['hangul', 'hangugeo'] },
  { code: 'kri', name: 'Krio', nativeName: 'Krio', flag: '🇸🇱', dir: 'ltr' },
  { code: 'ku', name: 'Kurdish (Kurmanji)', nativeName: 'Kurdî (Kurmancî)', flag: '🇮🇶', dir: 'ltr', aliases: ['kurmanji', 'kmr'] },
  { code: 'ckb', name: 'Kurdish (Sorani)', nativeName: 'کوردیی ناوەندی', flag: '🇮🇶', dir: 'rtl', aliases: ['sorani'] },
  { code: 'ky', name: 'Kyrgyz', nativeName: 'Кыргызча', flag: '🇰🇬', dir: 'ltr' },
  { code: 'lo', name: 'Lao', nativeName: 'ລາວ', flag: '🇱🇦', dir: 'ltr' },
  { code: 'ltg', name: 'Latgalian', nativeName: 'Latgalīšu', flag: '🇱🇻', dir: 'ltr' },
  { code: 'la', name: 'Latin', nativeName: 'Latina', flag: '🇻🇦', dir: 'ltr' },
  { code: 'lv', name: 'Latvian', nativeName: 'Latviešu', flag: '🇱🇻', dir: 'ltr' },
  { code: 'lij', name: 'Ligurian', nativeName: 'Ligure', flag: '🇮🇹', dir: 'ltr' },
  { code: 'li', name: 'Limburgish', nativeName: 'Limburgs', flag: '🇳🇱', dir: 'ltr' },
  { code: 'ln', name: 'Lingala', nativeName: 'Lingála', flag: '🇨🇩', dir: 'ltr' },
  { code: 'lt', name: 'Lithuanian', nativeName: 'Lietuvių', flag: '🇱🇹', dir: 'ltr' },
  { code: 'lmo', name: 'Lombard', nativeName: 'Lombard', flag: '🇮🇹', dir: 'ltr' },
  { code: 'lg', name: 'Luganda', nativeName: 'Luganda', flag: '🇺🇬', dir: 'ltr', aliases: ['ganda'] },
  { code: 'luo', name: 'Luo', nativeName: 'Dholuo', flag: '🇰🇪', dir: 'ltr' },
  { code: 'lb', name: 'Luxembourgish', nativeName: 'Lëtzebuergesch', flag: '🇱🇺', dir: 'ltr' },
  { code: 'mk', name: 'Macedonian', nativeName: 'Македонски', flag: '🇲🇰', dir: 'ltr' },
  { code: 'mad', name: 'Madurese', nativeName: 'Bhâsa Madhurâ', flag: '🇮🇩', dir: 'ltr' },
  { code: 'mai', name: 'Maithili', nativeName: 'मैथिली', flag: '🇮🇳', dir: 'ltr' },
  { code: 'mak', name: 'Makassar', nativeName: 'Basa Mangkasara', flag: '🇮🇩', dir: 'ltr' },
  { code: 'mg', name: 'Malagasy', nativeName: 'Malagasy', flag: '🇲🇬', dir: 'ltr' },
  { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu', flag: '🇲🇾', dir: 'ltr' },
  { code: 'ms-Arab', name: 'Malay (Jawi)', nativeName: 'بهاس ملايو (جاوي)', flag: '🇲🇾', dir: 'rtl', aliases: ['jawi'] },
  { code: 'ml', name: 'Malayalam', nativeName: 'മലയാളം', flag: '🇮🇳', dir: 'ltr' },
  { code: 'mt', name: 'Maltese', nativeName: 'Malti', flag: '🇲🇹', dir: 'ltr' },
  { code: 'mam', name: 'Mam', nativeName: 'Qyol Mam', flag: '🇬🇹', dir: 'ltr' },
  { code: 'gv', name: 'Manx', nativeName: 'Gaelg', flag: '🇮🇲', dir: 'ltr' },
  { code: 'mi', name: 'Maori', nativeName: 'Te Reo Māori', flag: '🇳🇿', dir: 'ltr' },
  { code: 'mr', name: 'Marathi', nativeName: 'मराठी', flag: '🇮🇳', dir: 'ltr' },
  { code: 'mh', name: 'Marshallese', nativeName: 'Kajin M̧ajeļ', flag: '🇲🇭', dir: 'ltr' },
  { code: 'mwr', name: 'Marwadi', nativeName: 'मारवाड़ी', flag: '🇮🇳', dir: 'ltr', aliases: ['marwari'] },
  { code: 'mfe', name: 'Mauritian Creole', nativeName: 'Kreol Morisien', flag: '🇲🇺', dir: 'ltr' },
  { code: 'chm', name: 'Meadow Mari', nativeName: 'Марий йылме', flag: '🇷🇺', dir: 'ltr', aliases: ['mari'] },
  { code: 'mni-Mtei', name: 'Meiteilon (Manipuri)', nativeName: 'ꯃꯩꯇꯩꯂꯣꯟ', flag: '🇮🇳', dir: 'ltr', aliases: ['mni', 'manipuri'] },
  { code: 'min', name: 'Minang', nativeName: 'Baso Minangkabau', flag: '🇮🇩', dir: 'ltr', aliases: ['minangkabau'] },
  { code: 'lus', name: 'Mizo', nativeName: 'Mizo ṭawng', flag: '🇮🇳', dir: 'ltr', aliases: ['lushai'] },
  { code: 'mn', name: 'Mongolian', nativeName: 'Монгол', flag: '🇲🇳', dir: 'ltr' },
  { code: 'my', name: 'Myanmar (Burmese)', nativeName: 'မြန်မာဘာသာ', flag: '🇲🇲', dir: 'ltr', aliases: ['burmese'] },
  { code: 'nhe', name: 'Nahuatl (Eastern Huasteca)', nativeName: 'Nahuatl', flag: '🇲🇽', dir: 'ltr', aliases: ['nah'] },
  { code: 'ndc-ZW', name: 'Ndau', nativeName: 'ChiNdau', flag: '🇿🇼', dir: 'ltr', aliases: ['ndau'] },
  { code: 'nr', name: 'Ndebele (South)', nativeName: 'IsiNdebele', flag: '🇿🇦', dir: 'ltr' },
  { code: 'new', name: 'Nepalbhasa (Newari)', nativeName: 'नेपालभाषा', flag: '🇳🇵', dir: 'ltr', aliases: ['newari'] },
  { code: 'ne', name: 'Nepali', nativeName: 'नेपाली', flag: '🇳🇵', dir: 'ltr' },
  { code: 'bm-Nkoo', name: 'NKo', nativeName: 'ߒߞߏ', flag: '🇬🇳', dir: 'rtl', aliases: ['nqo', 'nko'] },
  { code: 'no', name: 'Norwegian', nativeName: 'Norsk', flag: '🇳🇴', dir: 'ltr', aliases: ['nb', 'nn', 'bokmal', 'nynorsk'] },
  { code: 'nus', name: 'Nuer', nativeName: 'Thok Nath', flag: '🇸🇸', dir: 'ltr' },
  { code: 'oc', name: 'Occitan', nativeName: 'Occitan', flag: '🇫🇷', dir: 'ltr' },
  { code: 'or', name: 'Odia (Oriya)', nativeName: 'ଓଡ଼ିଆ', flag: '🇮🇳', dir: 'ltr', aliases: ['oriya'] },
  { code: 'om', name: 'Oromo', nativeName: 'Afaan Oromoo', flag: '🇪🇹', dir: 'ltr' },
  { code: 'os', name: 'Ossetian', nativeName: 'Ирон æвзаг', flag: '🌐', dir: 'ltr' },
  { code: 'pag', name: 'Pangasinan', nativeName: 'Pangasinan', flag: '🇵🇭', dir: 'ltr' },
  { code: 'pap', name: 'Papiamento', nativeName: 'Papiamentu', flag: '🇨🇼', dir: 'ltr' },
  { code: 'ps', name: 'Pashto', nativeName: 'پښتو', flag: '🇦🇫', dir: 'rtl', aliases: ['pushto'] },
  { code: 'fa', name: 'Persian', nativeName: 'فارسی', flag: '🇮🇷', dir: 'rtl', aliases: ['farsi'] },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', flag: '🇵🇱', dir: 'ltr' },
  { code: 'pt-PT', name: 'Portuguese (Portugal)', nativeName: 'Português (Portugal)', flag: '🇵🇹', dir: 'ltr', aliases: ['european portuguese'] },
  { code: 'pa', name: 'Punjabi (Gurmukhi)', nativeName: 'ਪੰਜਾਬੀ', flag: '🇮🇳', dir: 'ltr', aliases: ['panjabi'] },
  { code: 'pa-Arab', name: 'Punjabi (Shahmukhi)', nativeName: 'پنجابی (شاہ مکھی)', flag: '🇵🇰', dir: 'rtl', aliases: ['lahnda'] },
  { code: 'qu', name: 'Quechua', nativeName: 'Runasimi', flag: '🇵🇪', dir: 'ltr' },
  { code: 'kek', name: 'Qʼeqchiʼ', nativeName: 'Qʼeqchiʼ', flag: '🇬🇹', dir: 'ltr', aliases: ['qeqchi'] },
  { code: 'rom', name: 'Romani', nativeName: 'Romani čhib', flag: '🌐', dir: 'ltr' },
  { code: 'ro', name: 'Romanian', nativeName: 'Română', flag: '🇷🇴', dir: 'ltr', aliases: ['romana', 'romania', 'mo'] },
  { code: 'rn', name: 'Rundi', nativeName: 'Ikirundi', flag: '🇧🇮', dir: 'ltr', aliases: ['kirundi'] },
  { code: 'se', name: 'Sami (North)', nativeName: 'Davvisámegiella', flag: '🇳🇴', dir: 'ltr' },
  { code: 'sm', name: 'Samoan', nativeName: 'Gagana Sāmoa', flag: '🇼🇸', dir: 'ltr' },
  { code: 'sg', name: 'Sango', nativeName: 'Sängö', flag: '🇨🇫', dir: 'ltr' },
  { code: 'sa', name: 'Sanskrit', nativeName: 'संस्कृतम्', flag: '🇮🇳', dir: 'ltr' },
  { code: 'sat-Latn', name: 'Santali (Latin)', nativeName: 'Santali (Latin)', flag: '🇮🇳', dir: 'ltr' },
  { code: 'sat', name: 'Santali (Ol Chiki)', nativeName: 'ᱥᱟᱱᱛᱟᱲᱤ', flag: '🇮🇳', dir: 'ltr' },
  { code: 'gd', name: 'Scots Gaelic', nativeName: 'Gàidhlig', flag: '🏴󠁧󠁢󠁳󠁣󠁴󠁿', dir: 'ltr', aliases: ['scottish gaelic'] },
  { code: 'nso', name: 'Sepedi', nativeName: 'Sesotho sa Leboa', flag: '🇿🇦', dir: 'ltr', aliases: ['northern sotho'] },
  { code: 'sr', name: 'Serbian', nativeName: 'Српски', flag: '🇷🇸', dir: 'ltr', aliases: ['srpski'] },
  { code: 'st', name: 'Sesotho', nativeName: 'Sesotho', flag: '🇱🇸', dir: 'ltr', aliases: ['southern sotho'] },
  { code: 'crs', name: 'Seychellois Creole', nativeName: 'Seselwa Kreol', flag: '🇸🇨', dir: 'ltr' },
  { code: 'shn', name: 'Shan', nativeName: 'လိၵ်ႈတႆး', flag: '🇲🇲', dir: 'ltr' },
  { code: 'sn', name: 'Shona', nativeName: 'chiShona', flag: '🇿🇼', dir: 'ltr' },
  { code: 'scn', name: 'Sicilian', nativeName: 'Sicilianu', flag: '🇮🇹', dir: 'ltr' },
  { code: 'szl', name: 'Silesian', nativeName: 'Ślōnski', flag: '🇵🇱', dir: 'ltr' },
  { code: 'sd', name: 'Sindhi', nativeName: 'سنڌي', flag: '🇵🇰', dir: 'rtl' },
  { code: 'si', name: 'Sinhala', nativeName: 'සිංහල', flag: '🇱🇰', dir: 'ltr', aliases: ['sinhalese'] },
  { code: 'sk', name: 'Slovak', nativeName: 'Slovenčina', flag: '🇸🇰', dir: 'ltr', aliases: ['slovencina'] },
  { code: 'sl', name: 'Slovenian', nativeName: 'Slovenščina', flag: '🇸🇮', dir: 'ltr', aliases: ['slovene', 'slovenscina'] },
  { code: 'so', name: 'Somali', nativeName: 'Soomaali', flag: '🇸🇴', dir: 'ltr' },
  { code: 'su', name: 'Sundanese', nativeName: 'Basa Sunda', flag: '🇮🇩', dir: 'ltr' },
  { code: 'sus', name: 'Susu', nativeName: 'Sosoxui', flag: '🇬🇳', dir: 'ltr' },
  { code: 'sw', name: 'Swahili', nativeName: 'Kiswahili', flag: '🇹🇿', dir: 'ltr' },
  { code: 'ss', name: 'Swati', nativeName: 'SiSwati', flag: '🇸🇿', dir: 'ltr' },
  { code: 'sv', name: 'Swedish', nativeName: 'Svenska', flag: '🇸🇪', dir: 'ltr' },
  { code: 'ty', name: 'Tahitian', nativeName: 'Reo Tahiti', flag: '🇵🇫', dir: 'ltr' },
  { code: 'tg', name: 'Tajik', nativeName: 'Тоҷикӣ', flag: '🇹🇯', dir: 'ltr' },
  { code: 'ber-Latn', name: 'Tamazight', nativeName: 'Tamaziɣt', flag: '🇲🇦', dir: 'ltr', aliases: ['amazigh', 'berber'] },
  { code: 'ber', name: 'Tamazight (Tifinagh)', nativeName: 'ⵜⴰⵎⴰⵣⵉⵖⵜ', flag: '🇲🇦', dir: 'ltr', aliases: ['tifinagh'] },
  { code: 'ta', name: 'Tamil', nativeName: 'தமிழ்', flag: '🇮🇳', dir: 'ltr' },
  { code: 'tt', name: 'Tatar', nativeName: 'Татарча', flag: '🇷🇺', dir: 'ltr' },
  { code: 'te', name: 'Telugu', nativeName: 'తెలుగు', flag: '🇮🇳', dir: 'ltr' },
  { code: 'tet', name: 'Tetum', nativeName: 'Tetun', flag: '🇹🇱', dir: 'ltr' },
  { code: 'th', name: 'Thai', nativeName: 'ไทย', flag: '🇹🇭', dir: 'ltr' },
  { code: 'bo', name: 'Tibetan', nativeName: 'བོད་སྐད་', flag: '🌐', dir: 'ltr' },
  { code: 'ti', name: 'Tigrinya', nativeName: 'ትግርኛ', flag: '🇪🇷', dir: 'ltr' },
  { code: 'tiv', name: 'Tiv', nativeName: 'Tiv', flag: '🇳🇬', dir: 'ltr' },
  { code: 'tpi', name: 'Tok Pisin', nativeName: 'Tok Pisin', flag: '🇵🇬', dir: 'ltr' },
  { code: 'to', name: 'Tongan', nativeName: 'Lea fakatonga', flag: '🇹🇴', dir: 'ltr' },
  { code: 'lua', name: 'Tshiluba', nativeName: 'Tshiluba', flag: '🇨🇩', dir: 'ltr' },
  { code: 'ts', name: 'Tsonga', nativeName: 'Xitsonga', flag: '🇿🇦', dir: 'ltr' },
  { code: 'tn', name: 'Tswana', nativeName: 'Setswana', flag: '🇧🇼', dir: 'ltr' },
  { code: 'tcy', name: 'Tulu', nativeName: 'ತುಳು', flag: '🇮🇳', dir: 'ltr' },
  { code: 'tum', name: 'Tumbuka', nativeName: 'chiTumbuka', flag: '🇲🇼', dir: 'ltr' },
  { code: 'tk', name: 'Turkmen', nativeName: 'Türkmençe', flag: '🇹🇲', dir: 'ltr' },
  { code: 'tyv', name: 'Tuvan', nativeName: 'Тыва дыл', flag: '🇷🇺', dir: 'ltr' },
  { code: 'ak', name: 'Twi', nativeName: 'Twi / Akan', flag: '🇬🇭', dir: 'ltr', aliases: ['tw', 'akan'] },
  { code: 'udm', name: 'Udmurt', nativeName: 'Удмурт кыл', flag: '🇷🇺', dir: 'ltr' },
  { code: 'uk', name: 'Ukrainian', nativeName: 'Українська', flag: '🇺🇦', dir: 'ltr', aliases: ['ukrayinska'] },
  { code: 'ur', name: 'Urdu', nativeName: 'اردو', flag: '🇵🇰', dir: 'rtl' },
  { code: 'ug', name: 'Uyghur', nativeName: 'ئۇيغۇرچە', flag: '🌐', dir: 'rtl', aliases: ['uighur'] },
  { code: 'uz', name: 'Uzbek', nativeName: 'Oʻzbekcha', flag: '🇺🇿', dir: 'ltr' },
  { code: 've', name: 'Venda', nativeName: 'Tshivenḓa', flag: '🇿🇦', dir: 'ltr' },
  { code: 'vec', name: 'Venetian', nativeName: 'Vèneto', flag: '🇮🇹', dir: 'ltr' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', flag: '🇻🇳', dir: 'ltr', aliases: ['tieng viet'] },
  { code: 'war', name: 'Waray', nativeName: 'Winaray', flag: '🇵🇭', dir: 'ltr' },
  { code: 'cy', name: 'Welsh', nativeName: 'Cymraeg', flag: '🏴󠁧󠁢󠁷󠁬󠁳󠁿', dir: 'ltr' },
  { code: 'wo', name: 'Wolof', nativeName: 'Wolof', flag: '🇸🇳', dir: 'ltr' },
  { code: 'xh', name: 'Xhosa', nativeName: 'IsiXhosa', flag: '🇿🇦', dir: 'ltr' },
  { code: 'sah', name: 'Yakut', nativeName: 'Саха тыла', flag: '🇷🇺', dir: 'ltr', aliases: ['sakha'] },
  { code: 'yi', name: 'Yiddish', nativeName: 'ייִדיש', flag: '🌐', dir: 'rtl' },
  { code: 'yo', name: 'Yoruba', nativeName: 'Èdè Yorùbá', flag: '🇳🇬', dir: 'ltr' },
  { code: 'yua', name: 'Yucatec Maya', nativeName: 'Maaya Tʼaan', flag: '🇲🇽', dir: 'ltr', aliases: ['maya'] },
  { code: 'zap', name: 'Zapotec', nativeName: 'Diidxazá', flag: '🇲🇽', dir: 'ltr' },
  { code: 'zu', name: 'Zulu', nativeName: 'IsiZulu', flag: '🇿🇦', dir: 'ltr' },
];

export const POPULAR_LANGUAGE_CODES: string[] = [
  'en',
  'tr',
  'ro',
  'fr',
  'es',
  'de',
  'ar',
  'pt',
  'zh-CN',
  'ru',
  'hi',
  'it',
  'nl',
  'pl',
  'uk',
  'iw',
  'fa',
  'ur',
  'ja',
  'ko',
  'tl',
  'vi',
  'id',
  'sw',
];

export const STORAGE_KEY = 'monvera_language_preference';
export const LANGUAGE_CHANGE_EVENT = 'monvera_language_change';

const LEGACY_CODE_ALIASES: Record<string, string> = {
  he: 'iw',
  fil: 'tl',
  jv: 'jw',
  nb: 'no',
  nn: 'no',
  in: 'id',
  mo: 'ro',
  tw: 'ak',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  'zh-sg': 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hant': 'zh-TW',
  'zh-hk': 'zh-TW',
  'zh-mo': 'zh-TW',
  'pt-br': 'pt',
  'pt-pt': 'pt-PT',
  'fr-ca': 'fr-CA',
  'fa-af': 'fa-AF',
  prs: 'fa-AF',
  'crh-latn': 'crh-Latn',
  'iu-latn': 'iu-Latn',
  'ms-arab': 'ms-Arab',
  'pa-arab': 'pa-Arab',
  'sat-latn': 'sat-Latn',
  'ber-latn': 'ber-Latn',
  'bm-nkoo': 'bm-Nkoo',
  'mni-mtei': 'mni-Mtei',
  'ndc-zw': 'ndc-ZW',
};

const CODE_LOOKUP = new Map<string, SupportedLanguage>(
  SUPPORTED_LANGUAGES.map((lang) => [lang.code.toLowerCase(), lang])
);

declare global {
  interface Window {
    googleTranslateElementInit?: () => void;
    google?: any;
    __monvera_gt_initialized?: boolean;
  }
}

let latestRequestedLanguage: string | null = null;
let pendingApplyTimer: number | null = null;

/**
 * Normalize a language code or legacy/regional tag to a verified widget language code.
 */
export function normalizeLanguageCode(rawCode: string): string | null {
  if (!rawCode || typeof rawCode !== 'string') return null;
  const cleaned = rawCode.trim().replace(/_/g, '-');
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  const aliased = LEGACY_CODE_ALIASES[lower];
  if (aliased && CODE_LOOKUP.has(aliased.toLowerCase())) {
    return CODE_LOOKUP.get(aliased.toLowerCase())!.code;
  }

  const exact = CODE_LOOKUP.get(lower);
  if (exact) {
    return exact.code;
  }

  // Handle subtag fallbacks like 'he-IL' -> 'iw', 'fil-PH' -> 'tl', 'ro-RO' -> 'ro'
  const base = lower.split('-')[0];
  if (base) {
    const baseAlias = LEGACY_CODE_ALIASES[base];
    if (baseAlias && CODE_LOOKUP.has(baseAlias.toLowerCase())) {
      return CODE_LOOKUP.get(baseAlias.toLowerCase())!.code;
    }
    const baseExact = CODE_LOOKUP.get(base);
    if (baseExact) {
      return baseExact.code;
    }
  }

  return null;
}

export function getSupportedLanguage(langCode: string): SupportedLanguage | undefined {
  const normalized = normalizeLanguageCode(langCode);
  if (!normalized) return undefined;
  return CODE_LOOKUP.get(normalized.toLowerCase());
}

/**
 * Detect the appropriate language based on defined prioritization:
 * 1. Stored preference
 * 2. Turkey Priority Signal (Browser language = tr or Turkish TimeZone)
 * 3. Browser languages matching supported list (exact/alias first, then base prefix)
 * 4. Default: 'en'
 */
export function detectInitialLanguage(): string {
  // 1. Saved preference
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const normalized = normalizeLanguageCode(saved);
      if (normalized) {
        return normalized;
      }
    }
  } catch (err) {
    console.warn('[Translation] Could not read localStorage preference:', err);
  }

  // 2. Turkey Priority Signal (Timezone or Browser Language)
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const isTurkishTimeZone =
      timeZone.includes('Istanbul') ||
      timeZone.includes('Turkey') ||
      timeZone === 'Europe/Istanbul' ||
      timeZone === 'Asia/Istanbul';

    const browserLangs =
      typeof navigator !== 'undefined' && navigator.languages && navigator.languages.length > 0
        ? Array.from(navigator.languages)
        : [typeof navigator !== 'undefined' ? navigator.language || '' : ''];

    const hasTurkishBrowser = browserLangs.some((lang) => {
      const lower = lang.trim().toLowerCase().replace(/_/g, '-');
      return lower === 'tr' || lower.startsWith('tr-');
    });

    if (hasTurkishBrowser || isTurkishTimeZone) {
      return 'tr';
    }

    // 3. Match browser preference against supported languages (exact/alias first)
    for (const bLang of browserLangs) {
      const lower = bLang.trim().toLowerCase().replace(/_/g, '-');
      if (!lower) continue;
      const direct = LEGACY_CODE_ALIASES[lower] || CODE_LOOKUP.get(lower)?.code;
      if (direct && CODE_LOOKUP.has(direct.toLowerCase())) {
        return CODE_LOOKUP.get(direct.toLowerCase())!.code;
      }
    }

    for (const bLang of browserLangs) {
      const normalized = normalizeLanguageCode(bLang);
      if (normalized) {
        return normalized;
      }
    }
  } catch (err) {
    console.warn('[Translation] Language detection warning:', err);
  }

  // 4. Default fallback
  return 'en';
}

/**
 * Helper to clear Google Translate cookies cleanly
 */
export function clearGoogleTranslateCookies(): void {
  try {
    const past = 'expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;';
    const host = window.location.hostname;
    document.cookie = `googtrans=; ${past}`;
    if (host) {
      document.cookie = `googtrans=; ${past} domain=${host};`;
      const domainParts = host.split('.');
      if (domainParts.length > 2) {
        const rootDomain = domainParts.slice(-2).join('.');
        document.cookie = `googtrans=; ${past} domain=.${rootDomain};`;
      }
    }
  } catch {}
}

/**
 * Helper to set cookies for Google Translate
 */
export function setGoogleTranslateCookies(langCode: string) {
  if (langCode === 'en') {
    clearGoogleTranslateCookies();
    return;
  }
  try {
    const expires = 'expires=Fri, 31 Dec 9999 23:59:59 GMT';
    const host = window.location.hostname;

    // Both /auto/ and /en/ format
    const path = 'path=/;';
    document.cookie = `googtrans=/auto/${langCode}; ${expires}; ${path}`;
    document.cookie = `googtrans=/en/${langCode}; ${expires}; ${path}`;

    if (host && !host.includes('localhost') && host.includes('.')) {
      document.cookie = `googtrans=/auto/${langCode}; ${expires}; domain=${host}; ${path}`;
      document.cookie = `googtrans=/en/${langCode}; ${expires}; domain=${host}; ${path}`;
      // Also try parent domain if subdomain
      const domainParts = host.split('.');
      if (domainParts.length > 2) {
        const rootDomain = domainParts.slice(-2).join('.');
        document.cookie = `googtrans=/auto/${langCode}; ${expires}; domain=.${rootDomain}; ${path}`;
        document.cookie = `googtrans=/en/${langCode}; ${expires}; domain=.${rootDomain}; ${path}`;
      }
    }
  } catch (err) {
    console.warn('[Translation] Cookie setting error:', err);
  }
}

/**
 * Apply layout direction (RTL for Arabic, Hebrew, Persian, Urdu, etc.; LTR for others) and lang tag
 */
export function applyDocumentDirection(langCode: string) {
  if (typeof document === 'undefined') return;
  const language = getSupportedLanguage(langCode);
  const resolvedCode = language?.code || langCode;
  const isRtl = language ? language.dir === 'rtl' : resolvedCode === 'ar';
  const htmlLang =
    resolvedCode === 'iw'
      ? 'he'
      : resolvedCode === 'tl'
        ? 'fil'
        : resolvedCode === 'jw'
          ? 'jv'
          : resolvedCode;

  document.documentElement.dir = isRtl ? 'rtl' : 'ltr';
  document.documentElement.lang = htmlLang;

  if (isRtl) {
    document.documentElement.classList.add('rtl-mode');
  } else {
    document.documentElement.classList.remove('rtl-mode');
  }
}

function tryApplyToGoogleCombo(langCode: string): boolean {
  if (typeof document === 'undefined') return false;
  const select = document.querySelector<HTMLSelectElement>('.goog-te-combo');
  if (!select) return false;

  const options = Array.from(select.options);
  if (langCode === 'en') {
    const hasEnOption = options.some((opt) => opt.value === 'en');
    if (hasEnOption) {
      select.value = 'en';
      select.dispatchEvent(new Event('change'));
      clearGoogleTranslateCookies();
      return true;
    }
    // Already in native English state (no 'en' option in untranslated combo)
    if (select.value !== '') {
      select.value = '';
    }
    clearGoogleTranslateCookies();
    const isTranslatedDom =
      document.documentElement.classList.contains('translated-ltr') ||
      document.documentElement.classList.contains('translated-rtl');
    return !isTranslatedDom;
  }

  const hasTargetOption = options.some((opt) => opt.value === langCode);
  if (!hasTargetOption) return false;

  select.value = langCode;
  select.dispatchEvent(new Event('change'));
  return true;
}

function schedulePendingLanguageApply(): void {
  if (typeof window === 'undefined') return;
  if (pendingApplyTimer !== null) {
    window.clearInterval(pendingApplyTimer);
    pendingApplyTimer = null;
  }

  let attempts = 0;
  pendingApplyTimer = window.setInterval(() => {
    attempts++;
    const target = latestRequestedLanguage || getCurrentLanguage();
    if (!target) {
      if (pendingApplyTimer !== null) {
        window.clearInterval(pendingApplyTimer);
        pendingApplyTimer = null;
      }
      return;
    }

    const applied = tryApplyToGoogleCombo(target);
    if (applied || attempts >= 40) {
      if (pendingApplyTimer !== null) {
        window.clearInterval(pendingApplyTimer);
        pendingApplyTimer = null;
      }
    }
  }, 150);
}

/**
 * Change the active language across the entire application
 */
export function setLanguage(langCode: string, reloadIfNecessary = false): void {
  const language = getSupportedLanguage(langCode);
  if (!language) return;
  const targetCode = language.code;
  latestRequestedLanguage = targetCode;

  // 1. Save to localStorage
  try {
    localStorage.setItem(STORAGE_KEY, targetCode);
  } catch (e) {
    console.warn('[Translation] Failed to save language to localStorage:', e);
  }

  // 2. Set or clear Cookies
  setGoogleTranslateCookies(targetCode);

  // 3. Update Document Direction & Lang attribute
  applyDocumentDirection(targetCode);

  // 4. Dispatch local event for reactive components
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(LANGUAGE_CHANGE_EVENT, {
        detail: { lang: targetCode, language },
      })
    );
  }

  // 5. Trigger Google Translate dropdown if active in DOM
  let triggered = false;
  try {
    triggered = tryApplyToGoogleCombo(targetCode);
  } catch (err) {
    console.warn('[Translation] Could not directly trigger combo:', err);
  }

  // 6. If reload requested or translate wasn't triggered yet while script is still loading
  if (!triggered) {
    if (reloadIfNecessary && typeof window !== 'undefined') {
      window.location.reload();
    } else if (targetCode !== 'en') {
      schedulePendingLanguageApply();
    }
  }
}

/**
 * Get current active language code
 */
export function getCurrentLanguage(): string {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const normalized = normalizeLanguageCode(saved);
      if (normalized) {
        return normalized;
      }
    }
  } catch {}
  return detectInitialLanguage();
}

/**
 * Initialize Google Translate Script & Element
 * Ensures graceful fallback on failure, Turkish priority detection on first visit,
 * and RTL initialization.
 */
export function initTranslation(): void {
  if (typeof window === 'undefined' || window.__monvera_gt_initialized) return;
  window.__monvera_gt_initialized = true;

  const initialLang = getCurrentLanguage();
  latestRequestedLanguage = initialLang;

  // Apply cookies and direction immediately
  setGoogleTranslateCookies(initialLang);
  applyDocumentDirection(initialLang);

  // Ensure translation target div exists in body
  let container = document.getElementById('google_translate_element');
  if (!container) {
    container = document.createElement('div');
    container.id = 'google_translate_element';
    container.style.display = 'none';
    container.setAttribute('translate', 'no');
    container.classList.add('notranslate');
    document.body.appendChild(container);
  }

  // Callback executed when Google Translate library loads
  window.googleTranslateElementInit = () => {
    try {
      if (window.google && window.google.translate && window.google.translate.TranslateElement) {
        new window.google.translate.TranslateElement(
          {
            pageLanguage: 'en',
            includedLanguages: SUPPORTED_LANGUAGES.map((l) => l.code).join(','),
            autoDisplay: false,
            layout: window.google.translate.TranslateElement.InlineLayout?.HORIZONTAL,
          },
          'google_translate_element'
        );

        const desiredLang = latestRequestedLanguage || getCurrentLanguage();
        if (desiredLang && desiredLang !== 'en') {
          schedulePendingLanguageApply();
        }
      }
    } catch (err) {
      console.warn('[Translation] TranslateElement initialization error (graceful fallback to English):', err);
    }
  };

  // Load Google Translate script asynchronously with error handling
  try {
    const scriptId = 'google-translate-api-script';
    if (!document.getElementById(scriptId)) {
      const script = document.createElement('script');
      script.id = scriptId;
      script.type = 'text/javascript';
      script.src = 'https://translate.google.com/translate_a/element.js?cb=googleTranslateElementInit';
      script.async = true;
      script.defer = true;
      script.onerror = () => {
        console.warn(
          '[Translation] Google Translate script could not be loaded. Operating gracefully in default English.'
        );
      };
      document.body.appendChild(script);
    }
  } catch (err) {
    console.warn('[Translation] Script injection exception handled gracefully:', err);
  }
}
