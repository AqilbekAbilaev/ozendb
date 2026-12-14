// Guard against a subtle async bug: holding a synchronous `std::sync::Mutex`
// (or `RwLock`) guard across an `.await` can stall or deadlock the runtime. The
// stores here are deliberately written to lock-clone-drop *before* awaiting; this
// lint keeps that invariant from silently regressing as new async code is added.
// `deny` (not `warn`) so a regression fails a local `cargo clippy` too, not only CI's.
#![deny(clippy::await_holding_lock)]
// A #[tauri::command]'s parameters are the frontend's payload keys, so bundling them
// into a struct would change the wire shape to satisfy a style lint.
#![allow(clippy::too_many_arguments)]
// sqlx reads rows into tuples written out at the query; an alias would only move them.
#![allow(clippy::type_complexity)]

mod commands;
mod collection_history;
mod default_queries;
mod edits;
mod error;
mod error_log;
mod events;
mod export_watermarks;
mod folders;
mod history;
mod keybindings;
#[cfg(test)]
mod live_tests;
mod json_store;
mod keychain;
mod known_hosts;
mod menu;
mod node_tags;
mod operations;
mod persist;
mod mysql;
mod postgres;
mod pool;
mod record;
mod saved_queries;
mod settings;
mod shell;
mod ssh;
mod shell_history;
mod storage;
mod sync;
mod tabs;

mod time;
mod uri;
mod window_theme;

use commands::*;
use collection_history::CollectionHistoryStore;
use postgres::row_history::PgRowHistoryStore;
use default_queries::DefaultQueryStorage;
use export_watermarks::ExportWatermarkStorage;
use folders::FolderStorage;
use history::HistoryStorage;
use keybindings::KeybindingStorage;
use known_hosts::KnownHostsStore;
use node_tags::NodeTagStorage;
use operations::OperationsRegistry;
use pool::ConnectionPool;
use std::sync::Arc;
use saved_queries::SavedQueryStorage;
use postgres::query_library::PgQueryLibraryStore;
use settings::SettingsStorage;
use shell::ShellEngine;
use shell_history::ShellHistoryStorage;
use storage::Storage;
use sync::entitlement::EntitlementStorage;
use sync::keys::SyncKeysStorage;
use sync::run::{AppSync, LastSync, StatusEvents};
use sync::setup::PendingSetup;
use sync::state::SyncStateStorage;
use tabs::TabStorage;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A panic is always our defect, and the default hook only writes to stderr — which
    // nobody sees in a bundled app. Record it, then chain to the default so a terminal
    // run still prints the backtrace. Panics before setup are dropped (no store yet).
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        error_log::record("panic", &info.to_string());
        default_hook(info);
    }));
    sync::http::install_provider();

    tauri::Builder::default()
        .setup(|app| {
            let data_dir = match app.path().app_data_dir() {
                Ok(val) => val,
                Err(e) => return Err(e.into()),
            };
            // Before any store, so a failure setting the others is itself recordable.
            error_log::init(data_dir.join("error_log.json"));
            app.manage(FolderStorage::new(data_dir.join("folders.json")));
            app.manage(HistoryStorage::new(data_dir.join("history.json")));
            app.manage(SavedQueryStorage::new(data_dir.join("saved_queries.json")));
            app.manage(PgQueryLibraryStore::new(data_dir.join("pg_queries.json")));
            app.manage(commands::PgTransactions::default());
            app.manage(commands::MySqlTransactions::default());
            app.manage(DefaultQueryStorage::new(data_dir.join("default_queries.json")));
            app.manage(SettingsStorage::new(data_dir.join("settings.json")));
            app.manage(TabStorage::new(data_dir.join("tabs.json")));
            app.manage(NodeTagStorage::new(data_dir.join("node_tags.json")));
            app.manage(KeybindingStorage::new(data_dir.join("keybindings.json")));
            app.manage(ExportWatermarkStorage::new(data_dir.join("export_watermarks.json")));
            app.manage(CollectionHistoryStore::new(data_dir.join("collection_history.json")));
            app.manage(PgRowHistoryStore::new(data_dir.join("pg_row_history.json")));
            app.manage(EntitlementStorage::new(data_dir.join("entitlement.json")));
            app.manage(SyncStateStorage::new(data_dir.join("sync_state.json")));
            app.manage(SyncKeysStorage::new(data_dir.join("sync_keys.json")));
            app.manage(PendingSetup::default());
            app.manage(keychain::AccountKeychain::new(keychain::OsKeychain));
            // The host-key trust store is shared between the pool (real connect)
            // and Test Connection's temporary tunnel, so both honor the same TOFU
            // record. Managed as an Arc so the pool can own a clone.
            let known_hosts = Arc::new(KnownHostsStore::new(data_dir.join("known_hosts.json")));
            app.manage(Arc::clone(&known_hosts));
            // Broker for interactive first-contact host-key prompts; shared with
            // the pool so a tunnel established on connect can raise the prompt.
            let host_key_prompts = Arc::new(ssh::HostKeyPrompts::new());
            app.manage(Arc::clone(&host_key_prompts));
            let pool = ConnectionPool::new(
                Arc::clone(&known_hosts),
                Arc::clone(&host_key_prompts),
                app.handle().clone(),
            );
            let storage = Storage::new(data_dir.join("connections.json"));
            app.manage(AppContext { pool, storage });
            app.manage(ShellEngine::new());
            app.manage(ShellHistoryStorage::new(
                data_dir.join("shell_history.json"),
            ));
            // The single source of truth for the Operations pane; holds the app
            // handle so it can announce changes via the `operations-changed` event.
            app.manage(OperationsRegistry::new(
                data_dir.join("operations.json"),
                app.handle().clone(),
            ));

            // The main window is built here rather than auto-created from the config
            // (hence `"create": false` there) because clipboard access is a builder-only
            // option: without it WebKitGTK leaves `javascript-can-access-clipboard` off
            // and every `navigator.clipboard.writeText` in the app rejects with
            // NotAllowedError — silently, since a copy has nothing to fall back on.
            let main_config = match app.config().app.windows.iter().find(|w| w.label == "main") {
                Some(val) => val.clone(),
                None => return Err("no main window in the config".into()),
            };
            let main_builder =
                match tauri::WebviewWindowBuilder::from_config(app.handle(), &main_config) {
                    Ok(val) => val,
                    Err(e) => return Err(e.into()),
                };
            // Themed from the first frame; the app-wide call also covers native dialogs
            // and, on Windows, the menu (#274).
            let theme = window_theme::window_theme(&app.state::<SettingsStorage>().settings().theme);
            match main_builder.enable_clipboard_access().theme(Some(theme)).build() {
                Ok(_val) => {}
                Err(e) => return Err(e.into()),
            };
            app.set_theme(Some(theme));

            // Install the native OS menu (macOS system menu bar; native in-window
            // menu on Windows/Linux). Item clicks are emitted to the frontend,
            // which routes them through the existing handlers. The gated item
            // handles are kept in managed state so `set_menu_context` can toggle
            // their enabled flag as the selection changes.
            // Custom shortcut accelerators (empty = built-in defaults). Read here so
            // the native menu is built with the user's bindings; a rebind made later
            // takes effect on the next launch or the next engine switch's rebuild.
            // Neutral until the frontend reports a scope: launch shows Quickstart, and
            // building the full menu first would flash it.
            let key_overrides = app.state::<KeybindingStorage>().load();
            let built = match menu::build(app.handle(), &key_overrides, menu::MenuScope::Neutral) {
                Ok(val) => val,
                Err(e) => return Err(e.into()),
            };
            match menu::install(app.handle(), built.menu) {
                Ok(_val) => {}
                Err(e) => return Err(e.into()),
            };
            app.manage(menu::MenuItems(std::sync::Mutex::new(menu::MenuState {
                scope: menu::MenuScope::Neutral,
                gated: built.gated,
                accelerated: built.accelerated,
            })));
            app.on_menu_event(menu::handle_event);

            // Last, once every store it syncs is managed.
            app.manage(LastSync::default());
            let (sync, schedule) = sync::schedule::sync_loop(AppSync(app.handle().clone()), StatusEvents(app.handle().clone()), edits::subscribe());
            tauri::async_runtime::spawn(schedule);
            sync.start();
            app.manage(sync);

            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            test_connection,
            respond_ssh_host_key,
            forget_ssh_host,
            save_connection,
            update_connection,
            list_connections,
            delete_connection,
            disconnect,
            set_connection_open,
            set_connection_tag,
            update_last_accessed,
            open_document_window,
            list_databases,
            list_mysql_databases,
            list_mysql_tables,
            list_mysql_columns,
            list_mysql_foreign_keys,
            list_mysql_stored_programs,
            show_mysql_definition,
            browse_mysql_table,
            count_mysql_table,
            save_mysql_rows,
            list_mysql_row_history,
            clear_mysql_row_history,
            undo_mysql_row_edit,
            run_mysql_query,
            cancel_mysql_query,
            begin_mysql_transaction,
            commit_mysql_transaction,
            rollback_mysql_transaction,
            format_mysql_sql,
            explain_mysql_query,
            read_mysql_table_select,
            export_mysql_data,
            mysql_import_preview_csv,
            import_mysql_csv,
            list_mysql_users,
            create_mysql_user,
            drop_mysql_user,
            list_mysql_grants,
            grant_mysql_privileges,
            revoke_mysql_privileges,
            list_mysql_processes,
            kill_mysql_query,
            kill_mysql_connection,
            show_mysql_server_info,
            list_pg_databases,
            list_pg_schemas,
            list_pg_tables,
            list_pg_columns,
            list_pg_foreign_keys,
            pg_table_stats,
            pg_server_info,
            pg_server_settings,
            pg_routines,
            pg_routine_source,
            pg_sessions,
            pg_cancel_backend,
            pg_terminate_backend,
            pg_roles,
            create_pg_role,
            drop_pg_role,
            list_pg_grants,
            grant_pg_privileges,
            revoke_pg_privileges,
            export_pg_data,
            pg_import_preview,
            import_pg_csv,
            create_pg_schema,
            drop_pg_schema,
            create_pg_table,
            drop_pg_table,
            rename_pg_table,
            run_pg_query,
            cancel_pg_query,
            search_pg_tables,
            explain_pg_query,
            list_sql_history,
            push_sql_history,
            clear_sql_history,
            list_sql_saved,
            save_sql_query,
            delete_sql_saved,
            format_pg_sql,
            begin_pg_transaction,
            commit_pg_transaction,
            rollback_pg_transaction,
            browse_pg_table,
            count_pg_table,
            read_pg_table_select,
            update_pg_row,
            delete_pg_rows,
            insert_pg_row,
            list_pg_row_history,
            clear_pg_row_history,
            undo_pg_row_edit,
            create_collection,
            drop_database,
            drop_collection,
            rename_collection,
            create_database,
            find_documents,
            count_documents,
            kill_query,
            server_status,
            database_stats,
            current_ops,
            kill_op,
            get_profiling_status,
            set_profiling_level,
            list_profile,
            create_view,
            get_validator,
            set_validator,
            connection_uri,
            duplicate_connection,
            export_connections,
            import_connections,
            get_settings,
            update_settings,
            get_keybindings,
            update_keybindings,
            get_entitlement,
            get_account,
            sync_now,
            sync_status,
            sync_setup_status,
            create_sync_keys,
            finish_sync_setup,
            unlock_sync_with_password,
            unlock_sync_with_recovery_key,
            change_sync_password,
            replace_recovery_key,
            turn_off_sync,
            start_sign_in,
            poll_sign_in,
            sign_out,
            delete_account,
            insert_document,
            insert_documents,
            replace_document,
            delete_document,
            update_many,
            delete_many,
            clear_collection,
            explain_query,
            explain_aggregate,
            list_indexes,
            create_index,
            drop_index,
            set_index_hidden,
            index_stats,
            run_aggregate,
            export_collection,
            import_collection,
            import_collection_mapped,
            export_collection_fields,
            import_preview,
            stage_import_text,
            can_self_update,
            get_default_query,
            set_default_query,
            clear_default_query,
            get_open_tabs,
            set_open_tabs,
            get_node_tags,
            set_node_tag,
            clear_node_tags_under,
            list_saved_queries,
            save_query,
            delete_saved_query,
            get_query_history,
            push_query_history,
            clear_query_history,
            run_shell_command,
            close_shell_session,
            get_shell_history,
            push_shell_command,
            clear_shell_history,
            read_shell_script,
            write_shell_script,
            analyze_schema,
            export_schema,
            list_collection_history,
            clear_collection_history,
            restore_history,
            translate_sql,
            collection_stats,
            duplicate_collection,
            server_info,
            search_collections,
            list_gridfs_buckets,
            list_gridfs_files,
            gridfs_upload,
            gridfs_download,
            gridfs_delete,
            gridfs_rename,
            gridfs_set_metadata,
            gridfs_drop_bucket,
            gridfs_copy_bucket,
            list_users,
            create_user,
            copy_users_to_connection,
            drop_user,
            list_roles,
            list_functions,
            save_function,
            drop_function,
            map_reduce,
            copy_collection,
            copy_collection_to_connection,
            list_folders,
            create_folder,
            rename_folder,
            delete_folder,
            move_connection_to_folder,
            list_operations,
            list_error_log,
            clear_error_log,
            record_frontend_error,
            error_report_context,
            clear_operations,
            menu::set_menu_context,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                sync::run::before_quitting(app, api);
            }
        });
}
