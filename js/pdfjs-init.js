/* PDF.js 6 ships ES modules only, while the rest of the app is loaded as
   classic scripts. The module is NOT imported at page load: it is loaded on
   demand the first time a PDF is actually attached, so visitors who never
   upload a PDF never pay the ~300 KB parse + compile cost.
   The path is versioned: an upgrade replaces the directory and this constant. */
'use strict';

(function () {
    var PDFJS_VERSION = '6.4.299';
    var base = '/vendor/pdfjs/' + PDFJS_VERSION + '/';
    var libPromise = null;

    function loadPDF() {
        if (libPromise) return libPromise;
        libPromise = import(base + 'pdf.min.mjs').then(function (lib) {
            lib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
            window.pdfjsLib = lib;
            return lib;
        }).catch(function (error) {
            console.error('PDF.js failed to load:', error);
            return null;
        });
        return libPromise;
    }

    window.ChatBotPDF = { loadPDF: loadPDF };

})();
