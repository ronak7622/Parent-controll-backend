import { Request, Response } from 'express';
import { normalizeLangCode } from '../utils/lang';
import { Review } from '../models/Review';
import { Faq } from '../models/Faq';
import { User } from '../models/User';
import { Order } from '../models/Order';
import { Subscription } from '../models/Subscription';
import { resolveClientCountryCode, formatCountryDisplayName } from '../utils/geoRegion';

let reviewsSeeded = false;
let faqsSeeded = false;

const DEFAULT_REVIEWS = [
  {
    name: 'Jignesh Shah',
    location: 'Ahmedabad, India',
    rating: 5,
    text: "Bought this mainly for call recording on my 15-year-old son's OnePlus Nord. He was getting strange calls from unknown numbers. The audio clarity of the two-way recording is unbelievable — both sides sound crystal clear. Setup took less than 4 minutes via QR scan. Peace of mind is priceless.",
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-28T09:14:32Z'),
  },
  {
    name: 'Meenakshi Sundaram',
    location: 'Bengaluru, India',
    rating: 5,
    text: "The Live Screen mirror lets me check my daughter's active screen in one click from my office laptop browser. Zero lag, no root needed. As working parents we couldn't always be around when she attended online classes. Truly impressed with the engineering quality.",
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-27T11:05:44Z'),
  },
  {
    name: 'Dr. Harshil Mehta',
    location: 'Surat, India',
    rating: 5,
    text: 'Top-notch WhatsApp, Instagram, and Snapchat monitoring. I can see chats, notifications, and app usage cleanly from the dashboard. My son had been in a toxic group which I discovered early and handled calmly. Every parent needs this app.',
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-25T18:22:10Z'),
  },
  {
    name: 'Priya Nair',
    location: 'Kochi, India',
    rating: 5,
    text: "Live GPS location tracking and driving detection are spot-on accurate. I can check my daughter's live route, speed, and stops on the map from both the Parent App and Web Dashboard.",
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-23T08:47:55Z'),
  },
  {
    name: 'Suresh Iyer',
    location: 'Chennai, India',
    rating: 5,
    text: 'Screen time management and app limits are brilliant. I can block distracting apps or lock YouTube Shorts during study hours remotely. He actually started focusing more on studies after we set firm limits.',
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-21T20:33:18Z'),
  },
  {
    name: 'Kavitha Reddy',
    location: 'Hyderabad, India',
    rating: 4,
    text: 'The YouTube activity tracker and browser restriction saved my 12-year-old from age-inappropriate content. Dashboard is clean and easy to use on both mobile and web. Customer support responded within 2 hours.',
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-19T14:12:00Z'),
  },
  {
    name: 'Vikram Patel',
    location: 'Rajkot, India',
    rating: 5,
    text: 'No rooting required, works smoothly in stealth mode on Android, and the scheduled screenshots + auto-delete storage feature keeps everything organized without filling up cloud space.',
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-17T07:55:29Z'),
  },
  {
    name: 'Ananya Deshmukh',
    location: 'Pune, India',
    rating: 5,
    text: 'Easy QR code pairing and instant alerts when any permission is changed or an app is installed. Having both a mobile Parent App and full Web Dashboard makes monitoring effortless.',
    isVerified: true,
    isApproved: true,
    createdAt: new Date('2026-10-15T16:40:12Z'),
  },
];

const DEFAULT_FAQS = [
  {
    key: 'how_to_connect_device',
    order: 0,
    videoUrl: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
    question_i18n: {
      en: "How do I connect or pair my child's Android device?",
      hi: 'मैं अपने बच्चे के Android डिवाइस को कैसे कनेक्ट या पेयर करूँ?',
      gu: 'હું મારા બાળકના Android ડિવાઇસને કેવી રીતે કનેક્ટ કે પેર કરું?',
    },
    answer_i18n: {
      en: '1. Open Connect Device in your Parent App or Web Dashboard and download the companion app on your child’s Android phone.\n2. Open the companion app on the child phone and scan the QR code (or enter the 6-digit pairing code).\n3. Grant the required protection permissions (Accessibility, Usage Access, Location, and Device Admin).\n4. Set your 6-digit Secret Protection PIN and tap Finish.',
      hi: '1. अपने Parent App या Web Dashboard में Connect Device खोलें और बच्चे के Android फोन पर companion ऐप इंस्टॉल करें।\n2. बच्चे के फोन पर ऐप खोलकर QR कोड स्कैन करें (या 6 अंकों का पेयरिंग कोड डालें)।\n3. आवश्यक सुरक्षा अनुमतियाँ (Accessibility, Usage Access, Location और Device Admin) चालू करें।\n4. अपना 6 अंकों का Secret Protection PIN सेट करें और Finish पर टैप करें।',
      gu: '1. તમારા Parent App અથવા Web Dashboard માં Connect Device ખોલો અને બાળકના Android ફોનમાં companion એપ ઇન્સ્ટોલ કરો.\n2. બાળકના ફોનમાં એપ ખોલીને QR કોડ સ્કેન કરો (અથવા 6 અંકનો pairing code દાખલ કરો).\n3. જરૂરી સુરક્ષા permissions (Accessibility, Usage Access, Location, અને Device Admin) આપો.\n4. તમારો 6 અંકનો Secret Protection PIN સેટ કરીને Finish પર ટૅપ કરો.',
    },
  },
  {
    key: 'stealth_mode',
    order: 1,
    question_i18n: {
      en: 'Does the child know they are being monitored? How does Stealth Mode work?',
      hi: 'क्या बच्चे को पता चलता है कि उसकी निगरानी हो रही है? स्टेल्थ मोड कैसे काम करता है?',
      gu: 'શું બાળકને ખબર પડે છે કે તેની મોનિટરિંગ થઈ રહી છે? Stealth Mode કેવી રીતે કામ કરે છે?',
    },
    answer_i18n: {
      en: 'After completing setup on the child Android phone, you can enable Hide App (Stealth Mode) from the Parent App, Web Dashboard, or Child App. The app icon hides from the home screen and app drawer while protection runs quietly in the background. You can unhide it anytime remotely.',
      hi: 'चाइल्ड एंड्रॉइड फोन पर सेटअप पूरा करने के बाद आप पेरेंट ऐप या वेब डैशबोर्ड से Hide App (Stealth Mode) चालू कर सकते हैं। ऐप आइकन होम स्क्रीन और ऐप ड्रॉअर से छिप जाता है और सुरक्षा चुपचाप चलती रहती है। आप इसे कभी भी रिमोटली वापस दिखा सकते हैं।',
      gu: 'Child Android ફોન પર સેટઅપ પૂરું થયા પછી તમે Parent App અથવા Web Dashboard પરથી Hide App (Stealth Mode) ચાલુ કરી શકો છો. એપનું icon home screen અને app drawer માંથી છુપાઈ જાય છે અને મોનિટરિંગ શાંતિથી background માં ચાલુ રહે છે. તમે ગમે ત્યારે તેને remotely unhide કરી શકો છો.',
    },
  },
  {
    key: 'uninstall_protection',
    order: 2,
    question_i18n: {
      en: 'Can my child uninstall or tamper with the Child Protect app?',
      hi: 'क्या मेरा बच्चा ऐप को अनइंस्टॉल या बंद कर सकता है?',
      gu: 'શું મારું બાળક Child Protect એપને uninstall કે બંધ કરી શકે છે?',
    },
    answer_i18n: {
      en: 'We use Android Device Administrator protection and Accessibility guards so the child cannot easily uninstall the app or disable permissions. If Device Admin is disabled or tampered with, you receive an instant App Removed / Permission alert with an easy reconnect flow.',
      hi: 'हम Android Device Administrator और Accessibility सुरक्षा का उपयोग करते हैं ताकि बच्चा आसानी से ऐप को अनइंस्टॉल न कर सके। यदि कोई छेड़छाड़ होती है, तो आपको तुरंत अलर्ट मिलता है।',
      gu: 'અમે Android Device Administrator અને Accessibility સુરક્ષા વાપરીએ છીએ જેથી બાળક સરળતાથી એપ uninstall ન કરી શકે. જો કોઈ permission બદલે કે એપ હટાવવાનો પ્રયાસ કરે, તો તમને તરત જ alert મળે છે.',
    },
  },
  {
    key: 'web_and_app_access',
    order: 3,
    question_i18n: {
      en: 'Can I use both the Web Dashboard and the Parent Mobile App?',
      hi: 'क्या मैं वेब डैशबोर्ड और पेरेंट मोबाइल ऐप दोनों का उपयोग कर सकता हूँ?',
      gu: 'શું હું Web Dashboard અને Parent Mobile App બંને વાપરી શકું છું?',
    },
    answer_i18n: {
      en: 'Yes! Your subscription works seamlessly on both the Android Parent App and the Web Parent Dashboard (accessible from iPhone, Mac, Windows, or any browser). For account security, one active parent session is allowed at a time.',
      hi: 'हाँ! आपका सब्सक्रिप्शन एंड्रॉइड पेरेंट ऐप और वेब डैशबोर्ड (iPhone, Mac, Windows आदि किसी भी ब्राउज़र) दोनों पर काम करता है। सुरक्षा के लिए एक समय में एक ही सक्रिय सेशन अनुमत है।',
      gu: 'હા! તમારું subscription Android Parent App અને Web Parent Dashboard (iPhone, Mac, Windows કે કોઈ પણ browser) બંને પર કામ કરે છે. સુરક્ષા માટે એક સમયે એક જ active session ચાલુ રહે છે.',
    },
  },
  {
    key: 'no_root_required',
    order: 4,
    question_i18n: {
      en: 'Does the child phone need to be rooted?',
      hi: 'क्या चाइल्ड फोन को रूट करने की आवश्यकता है?',
      gu: 'શું Child ફોનને root કરવાની જરૂર છે?',
    },
    answer_i18n: {
      en: 'No rooting is required. All 30+ features — including Live Screen Mirror, Live Camera, Live One-Way Audio, Auto Call Recording, WhatsApp/Instagram/Snapchat monitoring, GPS & Driving Detection, and App Limits — work on standard non-rooted Android phones (Android 8+).',
      hi: 'किसी रूट की जरूरत नहीं है। सभी 30+ फीचर्स सामान्य नॉन-रूटेड एंड्रॉइड फोन (Android 8+) पर आसानी से काम करते हैं।',
      gu: 'જરાય root કરવાની જરૂર નથી. Live Screen Mirror, Live Camera, Live Audio, Auto Call Recording, Social Chat monitoring, GPS અને Driving Detection સહિત બધા 30+ features સામાન્ય non-rooted Android (8+) ફોન પર જ ચાલે છે.',
    },
  },
  {
    key: 'social_apps_covered',
    order: 5,
    question_i18n: {
      en: 'Which social apps and messengers can I monitor?',
      hi: 'मैं किन सोशल ऐप्स और मैसेंजर की निगरानी कर सकता हूँ?',
      gu: 'હું કઈ કઈ social apps અને chats મોનિટર કરી શકું?',
    },
    answer_i18n: {
      en: 'You can monitor WhatsApp, Instagram, Snapchat, Facebook, Messenger, and YouTube — including chat messages, notifications, keyword tracker alerts, app usage duration, and YouTube watch/search history & Shorts blocking.',
      hi: 'आप WhatsApp, Instagram, Snapchat, Facebook, Messenger और YouTube की निगरानी कर सकते हैं — जिसमें चैट, नोटिफिकेशन, कीवर्ड ट्रैकर, ऐप उपयोग और YouTube हिस्ट्री/शॉर्ट्स ब्लॉकिंग शामिल हैं।',
      gu: 'તમે WhatsApp, Instagram, Snapchat, Facebook, Messenger અને YouTube મોનિટર કરી શકો છો — જેમાં chat messages, notifications, keyword tracker, app usage, અને YouTube history / Shorts blocking સામેલ છે.',
    },
  },
  {
    key: 'live_and_recording',
    order: 6,
    question_i18n: {
      en: 'What is the difference between Live Streaming and Remote Recording?',
      hi: 'लाइव स्ट्रीमिंग और रिमोट रिकॉर्डिंग में क्या अंतर है?',
      gu: 'Live Streaming અને Remote Recording વચ્ચે શું તફાવત છે?',
    },
    answer_i18n: {
      en: 'Live Screen Mirror, Live Video Camera (front/rear), and Live One-Way Audio let you watch and listen in real time. Record Screen, Record Video, Record Audio, and Auto Call Recording save encrypted clips to your cloud storage so you can replay them anytime later.',
      hi: 'लाइव स्क्रीन मिरर, लाइव कैमरा और लाइव ऑडियो आपको रियल-टाइम में देखने-सुनने की सुविधा देते हैं, जबकि रिकॉर्डिंग फीचर्स क्लिप्स को क्लाउड में सेव करते हैं ताकि आप बाद में भी देख सकें।',
      gu: 'Live Screen Mirror, Live Camera અને Live One-Way Audio થી તમે real-time જોઈ/સાંભળી શકો છો, જ્યારે Record Screen, Record Video, Record Audio અને Auto Call Recording ક્લિપ્સને cloud માં save કરે છે જેથી તમે ગમે ત્યારે ફરી જોઈ શકો.',
    },
  },
  {
    key: 'location_driving_walking',
    order: 7,
    question_i18n: {
      en: 'How accurate are Live Location, Driving Detection, and Walking Detection?',
      hi: 'लाइव लोकेशन, ड्राइविंग और वॉकिंग डिटेक्शन कितने सटीक हैं?',
      gu: 'Live Location, Driving Detection અને Walking Detection કેટલા accurate છે?',
    },
    answer_i18n: {
      en: 'We use high-accuracy fused GPS + motion sensors so you get real-time coordinates, 90-day location history, and automatic Driving & Walking trip routes with start/stop/end points, distance, and max speed — even when the child screen is off or internet temporarily drops.',
      hi: 'हम हाई-एक्यूरेसी GPS और मोशन सेंसर का उपयोग करते हैं जिससे स्क्रीन ऑफ या इंटरनेट बंद होने पर भी ड्राइविंग और वॉकिंग ट्रिप सटीक रिकॉर्ड होती हैं।',
      gu: 'અમે high-accuracy fused GPS અને motion sensors વાપરીએ છીએ, જેથી screen off હોય કે થોડો સમય internet બંધ હોય તો પણ Driving અને Walking trips (route, speed, stops) ચોક્કસ record થાય છે.',
    },
  },
  {
    key: 'device_count',
    order: 8,
    question_i18n: {
      en: 'How many child devices can I connect to one Parent account?',
      hi: 'मैं एक पेरेंट अकाउंट से कितने चाइल्ड डिवाइस जोड़ सकता हूँ?',
      gu: 'હું એક Parent account સાથે કેટલા Child devices connect કરી શકું?',
    },
    answer_i18n: {
      en: 'Our standard paid plans support connecting multiple child devices (check the device limit shown on each plan card). You can switch between devices in one tap from the Parent App or Web Dashboard.',
      hi: 'हमारे पेड प्लान्स में आप कई चाइल्ड डिवाइस जोड़ सकते हैं (हर प्लान कार्ड पर डिवाइस लिमिट दी गई है) और एक टैप में उनके बीच स्विच कर सकते हैं।',
      gu: 'અમારા paid plans માં તમે multiple child devices connect કરી શકો છો (દરેક plan card પર device limit લખેલી છે) અને એક tap માં devices વચ્ચે switch કરી શકો છો.',
    },
  },
  {
    key: 'free_trial_and_demo',
    order: 9,
    question_i18n: {
      en: 'How do the Free Trial and Live Interactive Demo work?',
      hi: 'फ्री ट्रायल और लाइव डेमो कैसे काम करते हैं?',
      gu: 'Free Trial અને Live Interactive Demo કેવી રીતે કામ કરે છે?',
    },
    answer_i18n: {
      en: 'You can click "View Demo" anytime (even without logging in) to explore all 30+ features with sample data. New users also get a Free Trial plan to test real child device monitoring before choosing a monthly, 6-month, or yearly plan.',
      hi: 'आप बिना लॉगिन किए भी "View Demo" पर क्लिक करके सभी फीचर्स देख सकते हैं। नए उपयोगकर्ताओं को रियल डिवाइस पर टेस्ट करने के लिए फ्री ट्रायल भी मिलता है।',
      gu: 'તમે login કર્યા વગર પણ "View Demo" પર ક્લિક કરીને બધા 30+ features નો experience લઈ શકો છો. નવા યુઝર્સને real device પર test કરવા Free Trial પણ મળે છે.',
    },
  },
  {
    key: 'privacy_security',
    order: 10,
    question_i18n: {
      en: "Is my family's data private, encrypted, and deletable?",
      hi: 'क्या मेरे परिवार का डेटा सुरक्षित, एन्क्रिप्टेड और डिलीट करने योग्य है?',
      gu: 'શું મારા પરિવારનો ડેટા private, encrypted અને delete થઈ શકે તેવો છે?',
    },
    answer_i18n: {
      en: 'Yes. All traffic uses TLS/HTTPS encryption, sensitive logs are encrypted at rest, and only your authenticated Parent account can view them. You can enable Auto-Delete by retention days/categories, erase device data anytime, or permanently delete your entire account and cloud media in one click.',
      hi: 'हाँ। सारा डेटा एन्क्रिप्टेड रहता है। आप Auto-Delete सेट कर सकते हैं या कभी भी एक क्लिक में अपना पूरा अकाउंट और क्लाउड मीडिया हमेशा के लिए डिलीट कर सकते हैं।',
      gu: 'હા. બધો જ ડેટા TLS અને encryption થી સુરક્ષિત રહે છે. તમે Auto-Delete timer/categories set કરી શકો છો, અથવા ગમે ત્યારે એક ક્લિકમાં તમારું આખું account અને cloud media કાયમી delete કરી શકો છો.',
    },
  },
  {
    key: 'qr_pairing_setup',
    order: 11,
    question_i18n: {
      en: 'How do I connect and set up the Child Protect app on my child’s phone?',
      hi: 'मैं अपने बच्चे के फोन पर Child Protect ऐप को कैसे जोड़ूं और सेटअप करूं?',
      gu: 'હું મારા બાળકના ફોન પર Child Protect એપ કેવી રીતે connect અને setup કરું?',
    },
    answer_i18n: {
      en: 'Install the Child App on the child’s Android phone, sign in or scan the QR code / enter the 6-digit pairing code shown in your Parent App or Web Dashboard, grant the guided permissions, and optionally tap Hide App. Setup takes 3–4 minutes.',
      hi: 'बच्चे के एंड्रॉइड फोन पर Child App इंस्टॉल करें, अपने पेरेंट ऐप या वेब डैशबोर्ड में दिखने वाला QR कोड स्कैन करें या 6-अंकों का पेयरिंग कोड डालें, ज़रूरी अनुमतियाँ दें और चाहें तो Hide App चालू करें। सेटअप में केवल 3–4 मिनट लगते हैं।',
      gu: 'બાળકના Android ફોન પર Child App install કરો, Parent App કે Web Dashboard માં દેખાતો QR code scan કરો અથવા 6-અંકનો pairing code નાખો, guided permissions આપો અને પછી Hide App કરી શકો છો. આખું setup માત્ર 3–4 મિનિટમાં થઈ જાય છે.',
    },
  },
  {
    key: 'offline_and_battery_sync',
    order: 12,
    question_i18n: {
      en: 'Does monitoring still work if the child’s screen is off or internet is temporarily off?',
      hi: 'क्या बच्चे के फोन की स्क्रीन बंद होने या इंटरनेट न होने पर भी निगरानी काम करती है?',
      gu: 'જો બાળકના ફોનની screen off હોય કે થોડો સમય internet બંધ હોય, તો પણ monitoring ચાલશે?',
    },
    answer_i18n: {
      en: 'Yes. GPS location, driving/walking trips, call logs, SMS, and recordings are stored safely on the child device while offline and automatically sync to your Parent App and Web Dashboard as soon as internet reconnects.',
      hi: 'हाँ। इंटरनेट बंद होने पर GPS लोकेशन, ड्राइविंग/वॉकिंग ट्रिप, कॉल लॉग्स, SMS और रिकॉर्डिंग डिवाइस में सुरक्षित रहते हैं और इंटरनेट आते ही अपने आप सिंक हो जाते हैं।',
      gu: 'હા. Internet બંધ હોય ત્યારે GPS location, driving/walking trips, call logs, SMS, અને recordings ફોનમાં safe રહે છે અને internet આવતાં જ આપોઆપ Parent App અને Web Dashboard પર sync થઈ જાય છે.',
    },
  },
  {
    key: 'screen_time_app_limits',
    order: 13,
    question_i18n: {
      en: 'How do App Block, App Usage Limits, and Bedtime Schedules work?',
      hi: 'App Block, App Usage Limits और Bedtime शेड्यूल कैसे काम करते हैं?',
      gu: 'App Block, App Usage Limits અને Bedtime Schedules કેવી રીતે કામ કરે છે?',
    },
    answer_i18n: {
      en: 'From Installed Apps & App Uses, you can instantly block/unblock any app, set daily time limits (e.g., 30 mins/day for games), or schedule study/bedtime locks. Once the limit is reached, the app locks automatically on the child’s phone.',
      hi: 'Installed Apps और App Uses से आप किसी भी ऐप को तुरंत ब्लॉक/अनब्लॉक कर सकते हैं, दैनिक समय सीमा तय कर सकते हैं, या पढ़ाई/सोने का शेड्यूल लगा सकते हैं। समय पूरा होते ही ऐप अपने आप लॉक हो जाता है।',
      gu: 'Installed Apps અને App Uses માંથી તમે ગમે ત્યારે કોઈ પણ app block/unblock કરી શકો છો, દૈનિક time limit (દા.ત. games માટે 30 min) મૂકી શકો છો, અથવા study/bedtime schedule set કરી શકો છો. Limit પૂરી થતાં જ child ફોન પર તે app આપોઆપ lock થઈ જાય છે.',
    },
  },
  {
    key: 'auto_call_recording_contacts',
    order: 14,
    question_i18n: {
      en: 'How do Auto Call Recording and Contact Management work?',
      hi: 'Auto Call Recording और Contact Management कैसे काम करते हैं?',
      gu: 'Auto Call Recording અને Contact Management કેવી રીતે કામ કરે છે?',
    },
    answer_i18n: {
      en: 'Every incoming and outgoing call is logged with duration and contact name. When Auto Call Recording is enabled, two-way call audio is uploaded securely so you can play or download it from the Parent App or Web Dashboard. You can also view saved contacts and block unwanted numbers.',
      hi: 'हर इनकमिंग और आउटगोइंग कॉल अवधि और नाम के साथ लॉग होती है। Auto Call Recording चालू होने पर दोनों तरफ की ऑडियो रिकॉर्डिंग क्लाउड में सेव होती है जिसे आप कभी भी सुन सकते हैं। आप कॉन्टैक्ट्स देख सकते हैं और अनचाहे नंबर ब्लॉक कर सकते हैं।',
      gu: 'દરેક incoming/outgoing call તેના સમય અને contact name સાથે record થાય છે. Auto Call Recording ચાલુ હોય ત્યારે બંને બાજુનો અવાજ cloud માં save થાય છે જે તમે Parent App કે Web પરથી સાંભળી શકો છો, અને અજાણ્યા numbers block પણ કરી શકો છો.',
    },
  },
  {
    key: 'browser_youtube_keylogger',
    order: 15,
    question_i18n: {
      en: 'Can I block YouTube Shorts, restrict websites, and track typed keywords?',
      hi: 'क्या मैं YouTube Shorts ब्लॉक कर सकता हूँ, वेबसाइट प्रतिबंधित कर सकता हूँ और कीवर्ड ट्रैक कर सकता हूँ?',
      gu: 'શું હું YouTube Shorts block કરી શકું, websites restrict કરી શકું, અને typed keywords track કરી શકું?',
    },
    answer_i18n: {
      en: 'Yes. You can view YouTube watch & search history and block YouTube Shorts or the full YouTube app. In Browser settings, you can view visited URLs, Google search queries, and add blocked domains. Keyword Tracker alerts you with a screenshot whenever watched keywords are typed.',
      hi: 'हाँ। आप YouTube हिस्ट्री देख सकते हैं और YouTube Shorts या पूरा YouTube ब्लॉक कर सकते हैं। ब्राउज़र हिस्ट्री/सर्च देख सकते हैं, वेबसाइट ब्लॉक कर सकते हैं और Keyword Tracker से संदिग्ध शब्द टाइप होने पर स्क्रीनशॉट अलर्ट पा सकते हैं।',
      gu: 'હા. તમે YouTube watch/search history જોઈ શકો છો અને YouTube Shorts કે આખું YouTube block કરી શકો છો. Browser history/Google search જોઈને websites block કરી શકો છો, અને Keyword Tracker થી કોઈ ચોક્કસ શબ્દ type થાય ત્યારે screenshot સાથે alert મેળવી શકો છો.',
    },
  },
  {
    key: 'auto_delete_storage',
    order: 16,
    question_i18n: {
      en: 'How do Cloud Storage and Auto-Delete work?',
      hi: 'क्लाउड स्टोरेज और Auto-Delete कैसे काम करते हैं?',
      gu: 'Cloud Storage અને Auto-Delete કેવી રીતે કામ કરે છે?',
    },
    answer_i18n: {
      en: 'Your plan includes cloud storage for screenshots, videos, audios, call recordings, and logs. You can inspect storage usage per device and category, delete individual items anytime, or enable per-device Auto-Delete to automatically purge older files after your chosen retention period (e.g., 7 or 30 days).',
      hi: 'आपके प्लान में स्क्रीनशॉट, वीडियो, ऑडियो, कॉल रिकॉर्डिंग और लॉग्स के लिए क्लाउड स्टोरेज मिलता है। आप डिवाइस के अनुसार स्टोरेज देख सकते हैं या Auto-Delete चालू करके पुराने डेटा को 7 या 30 दिनों में अपने आप साफ कर सकते हैं।',
      gu: 'તમારા plan માં screenshots, videos, audios, call recordings અને logs માટે cloud storage મળે છે. તમે દરેક device ની storage usage જોઈ શકો છો અને Auto-Delete ચાલુ કરીને પસંદ કરેલા સમય (દા.ત. 7 કે 30 દિવસ) પછી જૂનો ડેટા આપોઆપ સાફ રાખી શકો છો.',
    },
  },
  {
    key: 'single_session_security',
    order: 17,
    question_i18n: {
      en: 'Why was I logged out when signing in on another phone or browser?',
      hi: 'दूसरे फोन या ब्राउज़र में लॉगिन करने पर मुझे पहले वाले से लॉगआउट क्यों कर दिया गया?',
      gu: 'બીજા ફોન કે browser માં login કરતાં પહેલાં વાળા device માંથી logout કેમ થઈ ગયું?',
    },
    answer_i18n: {
      en: 'For family privacy and account security, Child Protect allows one active parent session at a time across the Parent App and Web Dashboard. Signing in on a new device or browser automatically ends the previous session.',
      hi: 'परिवार की गोपनीयता और सुरक्षा के लिए Child Protect एक समय में केवल एक ही सक्रिय पेरेंट सेशन (ऐप या वेब) की अनुमति देता है। नए डिवाइस पर लॉगिन करने से पिछला सेशन अपने आप बंद हो जाता है।',
      gu: 'તમારા પરિવારની privacy અને account security માટે એક સમયે ફક્ત એક જ active parent session (App અથવા Web) ચાલુ રહી શકે છે. નવા device કે browser માં login કરતાં જ જૂનું session આપોઆપ logout થઈ જાય છે.',
    },
  },
  {
    key: 'plan_expiry_and_support',
    order: 18,
    question_i18n: {
      en: 'What happens when my plan expires, and how can I reach Support?',
      hi: 'मेरा प्लान समाप्त होने पर क्या होता है, और मैं सपोर्ट से कैसे संपर्क कर सकता हूँ?',
      gu: 'મારો plan expire થાય ત્યારે શું થાય છે, અને Support નો સંપર્ક કેવી રીતે કરવો?',
    },
    answer_i18n: {
      en: 'There is no unexpected auto-debit — you renew manually whenever you choose. After expiry, you get a Grace Period to renew without losing data. For any help, visit the Support page on Web or Help & Support inside the Parent App.',
      hi: 'कोई अनचाहा ऑटो-डेबिट नहीं होता — आप अपनी मर्जी से प्लान रिन्यू कर सकते हैं। एक्सपायरी के बाद डेटा सुरक्षित रखने के लिए ग्रेस पीरियड मिलता है। मदद के लिए वेब पर Support पेज या ऐप में Help & Support देखें।',
      gu: 'કોઈ અણધાર્યું auto-debit થતું નથી — તમે તમારી મરજી મુજબ manual renew કરી શકો છો. Plan expire થયા પછી data બચાવવા Grace Period મળે છે. કોઈ પણ મદદ માટે Web પર Support page અથવા Parent App માં Help & Support નો ઉપયોગ કરો.',
    },
  },
];

async function ensureReviewsSeeded() {
  if (reviewsSeeded) return;
  try {
    const count = await Review.countDocuments();
    if (count === 0) {
      await Review.insertMany(DEFAULT_REVIEWS);
    }
    reviewsSeeded = true;
  } catch (err: any) {
    console.warn('[REVIEWS-SEED-WARN]', err?.message);
  }
}

async function ensureFaqsSeeded() {
  if (faqsSeeded) return;
  try {
    const ops = DEFAULT_FAQS.map((f) => ({
      updateOne: {
        filter: { key: f.key },
        update: {
          $setOnInsert: {
            key: f.key,
            order: f.order,
            isActive: true,
            question_i18n: f.question_i18n,
            answer_i18n: f.answer_i18n,
            videoUrl: (f as any).videoUrl || '',
          },
        },
        upsert: true,
      },
    }));
    await Faq.bulkWrite(ops, { ordered: false });
    faqsSeeded = true;
  } catch (err: any) {
    console.warn('[FAQS-SEED-WARN]', err?.message);
  }
}

export const getPublicReviews = async (req: Request, res: Response) => {
  try {
    await ensureReviewsSeeded();
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const minRating = Number(req.query.minRating);
    const currentUserId = String(
      (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id || ''
    );

    const filter: Record<string, any> = { isApproved: true };
    if (Number.isFinite(minRating) && minRating >= 1 && minRating <= 5) {
      filter.rating = { $gte: minRating };
    }

    const [myReviews, topReviews] = await Promise.all([
      currentUserId
        ? Review.find({ ...filter, userId: currentUserId })
            .sort({ createdAt: -1 })
            .limit(10)
            .lean()
        : Promise.resolve([]),
      Review.find(
        currentUserId ? { ...filter, userId: { $ne: currentUserId } } : filter
      )
        .sort({ rating: -1, createdAt: -1 })
        .limit(limit)
        .lean(),
    ]);

    const reviews = [...myReviews, ...topReviews].slice(0, limit);

    const agg = await Review.aggregate([
      { $match: { isApproved: true } },
      {
        $group: {
          _id: '$rating',
          count: { $sum: 1 },
        },
      },
    ]);

    const breakdown: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let totalCount = 0;
    let weightedSum = 0;
    for (const row of agg) {
      const r = Number(row._id);
      const c = Number(row.count) || 0;
      if (r >= 1 && r <= 5) {
        breakdown[r] = c;
        totalCount += c;
        weightedSum += r * c;
      }
    }
    const averageRating = totalCount > 0 ? Math.round((weightedSum / totalCount) * 10) / 10 : 5;

    return res.json({
      success: true,
      reviews: reviews.map((r) => ({
        id: String(r._id),
        name: r.name,
        location: r.location || 'India',
        rating: r.rating,
        text: r.text,
        isVerified: r.isVerified !== false,
        createdAt: r.createdAt,
      })),
      summary: {
        averageRating,
        totalCount,
        breakdown,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to fetch reviews' });
  }
};

export const createReview = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Please sign in to submit a review.' });
    }

    const rating = Number(req.body?.rating);
    const text = String(req.body?.text || '').trim();
    const detectedCode = resolveClientCountryCode(req);
    const countryFallback = formatCountryDisplayName(detectedCode);
    const location = String(req.body?.location || '').trim() || countryFallback;
    const inputName = String(req.body?.name || '').trim();

    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5.' });
    }
    if (text.length < 10) {
      return res.status(400).json({ success: false, message: 'Please write at least 10 characters in your review.' });
    }

    const user = await User.findById(parentUserId).select('name email').lean();
    const displayName =
      inputName ||
      user?.name?.trim() ||
      (user?.email ? user.email.split('@')[0] : 'Parent');

    const [paidOrder, paidSub] = await Promise.all([
      Order.exists({
        parentUserId: String(parentUserId),
        status: { $in: ['completed', 'paid', 'success', 'queued'] },
      }),
      Subscription.exists({
        parentUserId: String(parentUserId),
        isTrial: { $ne: true },
        'planSnapshot.type': { $ne: 'trial' },
      }),
    ]);
    const isVerified = Boolean(paidOrder || paidSub);

    const existing = await Review.findOne({ userId: String(parentUserId) });
    if (existing) {
      existing.name = displayName.slice(0, 80);
      existing.location = location.slice(0, 80);
      existing.rating = Math.round(rating);
      existing.text = text.slice(0, 1200);
      existing.isVerified = isVerified;
      existing.isApproved = true;
      await existing.save();
      return res.status(200).json({
        success: true,
        updated: true,
        review: {
          id: String(existing._id),
          name: existing.name,
          location: existing.location,
          rating: existing.rating,
          text: existing.text,
          isVerified: existing.isVerified,
          createdAt: existing.createdAt,
        },
      });
    }

    const review = await Review.create({
      userId: String(parentUserId),
      name: displayName.slice(0, 80),
      location: location.slice(0, 80),
      rating: Math.round(rating),
      text: text.slice(0, 1200),
      isVerified,
      isApproved: true,
    });

    return res.status(201).json({
      success: true,
      review: {
        id: String(review._id),
        name: review.name,
        location: review.location,
        rating: review.rating,
        text: review.text,
        isVerified: review.isVerified,
        createdAt: review.createdAt,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to submit review' });
  }
};

export const getPublicFaqs = async (req: Request, res: Response) => {
  try {
    await ensureFaqsSeeded();
    const rawLang = normalizeLangCode(
      req.query.lang || req.headers['accept-language'] || 'en'
    );

    const docs = await Faq.find({ isActive: true }).sort({ order: 1, createdAt: 1 }).lean();

    const faqs = docs.map((d) => {
      const qMap = d.question_i18n || {};
      const aMap = d.answer_i18n || {};
      return {
        id: String(d._id),
        key: d.key,
        question: qMap[rawLang] || qMap.en || '',
        answer: aMap[rawLang] || aMap.en || '',
        videoUrl: ((d as any).videoUrl || '').trim(),
      };
    });

    return res.json({ success: true, lang: rawLang, faqs });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to fetch FAQs' });
  }
};
