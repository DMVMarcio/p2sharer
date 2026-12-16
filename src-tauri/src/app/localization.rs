#[tauri::command]
pub fn get_system_locale() -> Result<String, String> {
    #[cfg(windows)]
    {
        use windows::Win32::Globalization::GetUserDefaultLocaleName;
        use windows::Win32::System::SystemServices::LOCALE_NAME_MAX_LENGTH;
        let mut buffer = [0u16; LOCALE_NAME_MAX_LENGTH as usize];
        let length = unsafe { GetUserDefaultLocaleName(&mut buffer) };
        if length == 0 { return Err("Could not read Windows language".into()); }
        return String::from_utf16(&buffer[..length as usize - 1]).map_err(|error| error.to_string());
    }
    #[cfg(not(windows))]
    Ok("en".into())
}

pub struct NoteDialogCopy {
    pub open_title: &'static str,
    pub save_title: &'static str,
    pub open_filter: &'static str,
    pub save_filter: &'static str,
    pub file_name: &'static str,
}

pub fn note_dialog_copy(language: Option<&str>) -> NoteDialogCopy {
    if language == Some("pt-BR") {
        NoteDialogCopy { open_title: "Abrir nota", save_title: "Salvar nota", open_filter: "Notas",
            save_filter: "Notas com formatação", file_name: "nota.html" }
    } else {
        NoteDialogCopy { open_title: "Open note", save_title: "Save note", open_filter: "Notes",
            save_filter: "Rich text notes", file_name: "note.html" }
    }
}


pub fn whiteboard_dialog_copy(language: Option<&str>) -> NoteDialogCopy {
    match language {
        Some("pt-BR") => NoteDialogCopy { open_title: "Importar quadro", save_title: "Exportar quadro", open_filter: "Quadro branco", save_filter: "Quadro branco", file_name: "whiteboard.p2board" },
        Some("es") => NoteDialogCopy { open_title: "Importar pizarra", save_title: "Exportar pizarra", open_filter: "Pizarra", save_filter: "Pizarra", file_name: "whiteboard.p2board" },
        Some("fr") => NoteDialogCopy { open_title: "Importer un tableau", save_title: "Exporter le tableau", open_filter: "Tableau blanc", save_filter: "Tableau blanc", file_name: "whiteboard.p2board" },
        Some("de") => NoteDialogCopy { open_title: "Whiteboard importieren", save_title: "Whiteboard exportieren", open_filter: "Whiteboard", save_filter: "Whiteboard", file_name: "whiteboard.p2board" },
        Some("it") => NoteDialogCopy { open_title: "Importa lavagna", save_title: "Esporta lavagna", open_filter: "Lavagna", save_filter: "Lavagna", file_name: "whiteboard.p2board" },
        Some("zh-CN") => NoteDialogCopy { open_title: "导入白板", save_title: "导出白板", open_filter: "白板", save_filter: "白板", file_name: "whiteboard.p2board" },
        Some("zh-TW") => NoteDialogCopy { open_title: "匯入白板", save_title: "匯出白板", open_filter: "白板", save_filter: "白板", file_name: "whiteboard.p2board" },
        Some("ja") => NoteDialogCopy { open_title: "ホワイトボードを読み込む", save_title: "ホワイトボードを出力", open_filter: "ホワイトボード", save_filter: "ホワイトボード", file_name: "whiteboard.p2board" },
        Some("ko") => NoteDialogCopy { open_title: "화이트보드 가져오기", save_title: "화이트보드 내보내기", open_filter: "화이트보드", save_filter: "화이트보드", file_name: "whiteboard.p2board" },
        Some("hi") => NoteDialogCopy { open_title: "व्हाइटबोर्ड आयात करें", save_title: "व्हाइटबोर्ड निर्यात करें", open_filter: "व्हाइटबोर्ड", save_filter: "व्हाइटबोर्ड", file_name: "whiteboard.p2board" },
        Some("fi") => NoteDialogCopy { open_title: "Tuo valkotaulu", save_title: "Vie valkotaulu", open_filter: "Valkotaulu", save_filter: "Valkotaulu", file_name: "whiteboard.p2board" },
        Some("ru") => NoteDialogCopy { open_title: "Импорт доски", save_title: "Экспорт доски", open_filter: "Доска", save_filter: "Доска", file_name: "whiteboard.p2board" },
        _ => NoteDialogCopy { open_title: "Import whiteboard", save_title: "Export whiteboard", open_filter: "Whiteboard", save_filter: "Whiteboard", file_name: "whiteboard.p2board" },
    }
}

pub struct BrowserDialogCopy {
    pub extension_title: &'static str,
    pub download_title: &'static str,
}

pub fn browser_dialog_copy(language: Option<&str>) -> BrowserDialogCopy {
    if language == Some("pt-BR") {
        BrowserDialogCopy { extension_title: "Selecionar extensão", download_title: "Salvar download do Navegador" }
    } else {
        BrowserDialogCopy { extension_title: "Select extension", download_title: "Save shared browser download" }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_locale_is_valid_text() {
        let locale = get_system_locale().expect("Windows must expose its user locale");
        assert!(!locale.is_empty());
        assert!(!locale.contains('\0'));
    }
    #[test]
    fn native_note_dialog_copy_uses_the_app_language() {
        assert_eq!(note_dialog_copy(Some("pt-BR")).file_name, "nota.html");
        assert_eq!(note_dialog_copy(Some("en")).open_title, "Open note");
        assert_eq!(note_dialog_copy(None).file_name, "note.html");
        assert_eq!(browser_dialog_copy(Some("pt-BR")).extension_title, "Selecionar extensão");
        assert_eq!(browser_dialog_copy(Some("en")).download_title, "Save shared browser download");
    }
}

/// Maps a Windows locale name to an app language, matching the frontend's `normalizeLanguage`.
pub fn app_language(locale: &str) -> &'static str {
    let lower = locale.to_ascii_lowercase().replace('_', "-");
    let mut tags = lower.split('-');
    let primary = tags.next().unwrap_or_default();
    let subtags: Vec<&str> = tags.collect();
    match primary {
        "pt" => "pt-BR",
        "zh" if subtags.contains(&"hant") => "zh-TW",
        "zh" if subtags.contains(&"hans") => "zh-CN",
        "zh" if subtags.iter().any(|tag| matches!(*tag, "tw" | "hk" | "mo")) => "zh-TW",
        "zh" => "zh-CN",
        "es" => "es",
        "fr" => "fr",
        "de" => "de",
        "it" => "it",
        "ja" => "ja",
        "ko" => "ko",
        "hi" => "hi",
        "fi" => "fi",
        "ru" => "ru",
        _ => "en",
    }
}

pub struct StartupConflictCopy {
    pub title: &'static str,
    pub body: &'static str,
}

/// Shown when another P2Sharer version holds the shared WebView2 data folder.
pub fn startup_conflict_copy(language: &str) -> StartupConflictCopy {
    let body = match language {
        "pt-BR" => "Outra versão do P2Sharer está aberta. Feche-a (inclusive na bandeja do sistema) e abra o P2Sharer de novo.",
        "es" => "Hay otra versión de P2Sharer abierta. Ciérrala (también en la bandeja del sistema) y vuelve a abrir P2Sharer.",
        "fr" => "Une autre version de P2Sharer est ouverte. Ferme-la (y compris dans la zone de notification) puis relance P2Sharer.",
        "de" => "Eine andere P2Sharer-Version ist geöffnet. Schließe sie (auch im Infobereich) und starte P2Sharer erneut.",
        "it" => "È aperta un'altra versione di P2Sharer. Chiudila (anche dall'area di notifica) e riapri P2Sharer.",
        "zh-CN" => "另一个版本的 P2Sharer 正在运行。请将其关闭（包括系统托盘中的），然后重新打开 P2Sharer。",
        "zh-TW" => "另一個版本的 P2Sharer 正在執行。請將其關閉（包括系統匣中的），然後重新開啟 P2Sharer。",
        "ja" => "別のバージョンの P2Sharer が開いています。（システムトレイも含めて）閉じてから、P2Sharer を開き直してください。",
        "ko" => "다른 버전의 P2Sharer가 열려 있습니다. (시스템 트레이 포함) 닫은 뒤 P2Sharer를 다시 여세요.",
        "hi" => "P2Sharer का दूसरा संस्करण खुला है। उसे (सिस्टम ट्रे सहित) बंद करें और P2Sharer फिर से खोलें।",
        "fi" => "Toinen P2Sharer-versio on auki. Sulje se (myös ilmoitusalueelta) ja avaa P2Sharer uudelleen.",
        "ru" => "Открыта другая версия P2Sharer. Закройте её (в том числе в области уведомлений) и снова запустите P2Sharer.",
        _ => "Another version of P2Sharer is open. Close it (including from the system tray) and open P2Sharer again.",
    };
    StartupConflictCopy { title: "P2Sharer", body }
}

pub struct UiStallCopy {
    pub title: &'static str,
    pub body: &'static str,
    pub restart: &'static str,
    pub close: &'static str,
    pub wait: &'static str,
}

/// Shown natively while the interface is stuck and cannot draw its own dialog.
pub fn ui_stall_copy(language: &str) -> UiStallCopy {
    let [title, body, restart, close, wait] = match language {
        "pt-BR" => [
            "O P2Sharer parou de responder",
            "Você pode esperar ou reiniciar o app. Ao reiniciar, você sai da sala e pode entrar de novo. O motivo foi salvo nos logs.",
            "Reiniciar",
            "Fechar",
            "Esperar",
        ],
        "es" => [
            "P2Sharer dejó de responder",
            "Puedes esperar o reiniciar la app. Al reiniciar, sales de la sala y puedes volver a entrar. El motivo quedó guardado en los registros.",
            "Reiniciar",
            "Cerrar",
            "Esperar",
        ],
        "fr" => [
            "P2Sharer ne répond plus",
            "Tu peux attendre ou redémarrer l'app. En redémarrant, tu quittes le salon et tu peux y revenir. La cause est enregistrée dans les journaux.",
            "Redémarrer",
            "Fermer",
            "Attendre",
        ],
        "de" => [
            "P2Sharer reagiert nicht mehr",
            "Du kannst warten oder die App neu starten. Beim Neustart verlässt du den Raum und kannst wieder beitreten. Die Ursache steht in den Protokollen.",
            "Neu starten",
            "Schließen",
            "Warten",
        ],
        "it" => [
            "P2Sharer non risponde più",
            "Puoi aspettare o riavviare l'app. Riavviando esci dalla stanza e puoi rientrare. Il motivo è stato salvato nei log.",
            "Riavvia",
            "Chiudi",
            "Aspetta",
        ],
        "zh-CN" => [
            "P2Sharer 已停止响应",
            "你可以等待或重启应用。重启后会离开房间，之后可以重新加入。原因已保存到日志中。",
            "重启",
            "关闭",
            "等待",
        ],
        "zh-TW" => [
            "P2Sharer 已停止回應",
            "你可以等待或重新啟動應用程式。重新啟動後會離開房間，之後可以再次加入。原因已儲存到記錄中。",
            "重新啟動",
            "關閉",
            "等待",
        ],
        "ja" => [
            "P2Sharer が応答していません",
            "このまま待つか、アプリを再起動できます。再起動するとルームから退出しますが、入り直せます。原因はログに保存しました。",
            "再起動",
            "閉じる",
            "待つ",
        ],
        "ko" => [
            "P2Sharer가 응답하지 않습니다",
            "기다리거나 앱을 다시 시작할 수 있습니다. 다시 시작하면 방에서 나가지만 다시 들어올 수 있습니다. 원인은 로그에 저장했습니다.",
            "다시 시작",
            "닫기",
            "기다리기",
        ],
        "hi" => [
            "P2Sharer जवाब नहीं दे रहा है",
            "आप इंतज़ार कर सकते हैं या ऐप फिर से शुरू कर सकते हैं। ऐसा करने पर आप रूम से बाहर हो जाएंगे और फिर से जुड़ सकते हैं। कारण लॉग में सहेजा गया है।",
            "फिर से शुरू करें",
            "बंद करें",
            "इंतज़ार करें",
        ],
        "fi" => [
            "P2Sharer ei vastaa",
            "Voit odottaa tai käynnistää sovelluksen uudelleen. Uudelleenkäynnistys poistaa sinut huoneesta, mutta voit liittyä takaisin. Syy tallennettiin lokiin.",
            "Käynnistä uudelleen",
            "Sulje",
            "Odota",
        ],
        "ru" => [
            "P2Sharer не отвечает",
            "Можно подождать или перезапустить приложение. При перезапуске вы выйдете из комнаты, но сможете войти снова. Причина сохранена в журнале.",
            "Перезапустить",
            "Закрыть",
            "Подождать",
        ],
        _ => [
            "P2Sharer stopped responding",
            "You can wait or restart the app. Restarting leaves the room, and you can join again. The cause was saved to the logs.",
            "Restart",
            "Close",
            "Wait",
        ],
    };
    UiStallCopy { title, body, restart, close, wait }
}
