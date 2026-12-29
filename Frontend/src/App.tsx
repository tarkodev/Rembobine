import { useEffect, useState, createContext } from 'react';
import Settings from './Pages/settings';
import Menu from './menu';
import Sessions from './Pages/sessions';
import Clips from './Pages/clips';
import ReplayBuffer from './Pages/replay-buffer';
import Highlights from './Pages/highlights';
import Screenshots from './Pages/screenshots';
import Trash from './Pages/trash';
import ScreenshotViewer from './Components/ScreenshotViewer';
import { resolveScreenshot, screenshotKey } from './Utils/ScreenshotUtils';
import TrashUndo from './Components/TrashUndo';
import { SettingsProvider } from './Context/SettingsContext';
import { AppStateProvider } from './Context/AppStateContext';
import Video from './Pages/video';
import { useSelectedVideo } from './Context/SelectedVideoContext';
import { useSelectedMenu } from './Context/SelectedMenuContext';
import { themeChange } from 'theme-change';
import { useSettings } from './Context/SettingsContext';
import { useAppState } from './Context/AppStateContext';
import {
  CONTENT_MENU_ITEMS,
  DEFAULT_MENU_ITEMS,
  MenuItemId,
  type Screenshot,
  menuItemHasContent,
} from './Models/types';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { DndProvider } from 'react-dnd';
import { SegmentsProvider } from './Context/SegmentsContext';
import { UploadProvider } from './Context/UploadContext';
import { ImportProvider } from './Context/ImportContext';
import { ContentMigrationProvider } from './Context/ContentMigrationContext';
import { WebSocketProvider } from './Context/WebSocketContext';
import { ClippingProvider } from './Context/ClippingContext';
import { AiHighlightsProvider } from './Context/AiHighlightsContext';
import { CompressionProvider } from './Context/CompressionContext';
import { UpdateProvider } from './Context/UpdateContext';
import { ObsDownloadProvider } from './Context/ObsDownloadContext';
import { ReleaseNote } from './Models/WebSocketMessages';
import { ScrollProvider } from './Context/ScrollContext';
import { ModalProvider } from './Context/ModalContext';
import { GeneralMessagesProvider } from './Context/GeneralMessagesContext';
import MigrationOverlay from './Components/MigrationOverlay';
import SetupProfileModal from './Components/SetupProfileModal';
import { useAuth } from './Hooks/useAuth';
import { useProfile } from './Hooks/useUserProfile';

// Create a context for release notes that can be accessed globally
export const ReleaseNotesContext = createContext<{
  releaseNotes: ReleaseNote[];
  setReleaseNotes: (notes: ReleaseNote[]) => void;
}>({
  releaseNotes: [],
  setReleaseNotes: () => {},
});

function App() {
  useEffect(() => {
    themeChange(false);
  }, []);

  const { session, signOut } = useAuth();
  const { data: profile } = useProfile();

  const {
    selectedVideo,
    linkedScreenshot,
    playlist,
    selectLinkedScreenshot,
    setSelectedVideo,
    goBack,
  } = useSelectedVideo();
  const { selectedMenu, setSelectedMenu } = useSelectedMenu();
  const mediaMenu = linkedScreenshot
    ? 'Screenshots'
    : selectedVideo && CONTENT_MENU_ITEMS[selectedVideo.type];
  const [selectedScreenshot, setSelectedScreenshot] = useState<Screenshot | null>(null);
  const settings = useSettings();
  const appState = useAppState();
  const savedVideo = selectedVideo && appState.content.find((item) => item.id === selectedVideo.id);
  const removedVideo = selectedVideo && !selectedVideo.id.startsWith('live-') && !savedVideo;
  const savedScreenshot = resolveScreenshot(appState.screenshots, linkedScreenshot);
  const removedScreenshot = linkedScreenshot && !savedScreenshot;
  useEffect(() => {
    if (removedVideo || removedScreenshot) goBack();
  }, [removedVideo, selectedVideo?.id, removedScreenshot, linkedScreenshot?.filePath, goBack]);
  const needsUsername =
    settings.enableAccountAndSharing && session && profile?.username?.startsWith('user_');

  useEffect(() => {
    if (!settings.enableAccountAndSharing && session) {
      signOut();
    }
  }, [settings.enableAccountAndSharing, session, signOut]);

  // If the current menu becomes hidden (and has no content keeping it visible),
  // fall back to the default (or first reachable item).
  useEffect(() => {
    const items =
      settings.menuItems && settings.menuItems.length > 0 ? settings.menuItems : DEFAULT_MENU_ITEMS;

    const isReachable = (id: MenuItemId) =>
      id === 'Settings' ||
      items.find((m) => m.id === id)?.visible === true ||
      menuItemHasContent(id, appState.content, appState.screenshots);

    // Trash is always reachable from Storage, even if new deletions go to Windows.
    if (selectedMenu === 'Trash' || isReachable(selectedMenu as MenuItemId)) return;

    const defaultId = (settings.defaultMenuItem ?? 'Full Sessions') as MenuItemId;
    const fallback =
      (isReachable(defaultId) ? defaultId : null) ??
      items.find((m) => isReachable(m.id as MenuItemId))?.id;
    if (fallback) {
      setSelectedMenu(fallback);
    }
  }, [
    settings.menuItems,
    settings.defaultMenuItem,
    selectedMenu,
    setSelectedMenu,
    appState.content,
    appState.screenshots,
  ]);

  const handleMenuSelection = (menu: MenuItemId | string) => {
    setSelectedVideo(null);
    setSelectedScreenshot(null);
    setSelectedMenu(menu);
  };

  const renderContent = () => {
    if (linkedScreenshot) {
      if (!savedScreenshot) return null;
      const byKey = new Map(appState.screenshots.map((item) => [screenshotKey(item), item]));
      const ordered = playlist.flatMap((key) => byKey.get(key) ?? []);
      const index = ordered.indexOf(savedScreenshot);
      return (
        <ScreenshotViewer
          screenshot={savedScreenshot}
          onBack={goBack}
          navigation={
            index < 0
              ? undefined
              : {
                  previous: ordered[index - 1],
                  next: ordered[index + 1],
                  onSelect: selectLinkedScreenshot,
                }
          }
        />
      );
    }

    if (selectedVideo) {
      if (removedVideo) return null;
      return (
        <DndProvider backend={HTML5Backend}>
          <Video key={selectedVideo.id} video={savedVideo ?? selectedVideo} />
        </DndProvider>
      );
    }

    switch (selectedMenu) {
      case 'Full Sessions':
        return <Sessions />;
      case 'Replay Buffer':
        return <ReplayBuffer />;
      case 'Clips':
        return <Clips />;
      case 'Highlights':
        return <Highlights />;
      case 'Screenshots':
        return (
          <Screenshots selectedScreenshot={selectedScreenshot} onSelect={setSelectedScreenshot} />
        );
      case 'Settings':
        return <Settings />;
      case 'Trash':
        return <Trash key={settings.contentFolder} />;
      default:
        return <Sessions />;
    }
  };

  return (
    <div className="flex h-screen w-screen">
      {needsUsername && <SetupProfileModal />}
      <TrashUndo key={settings.contentFolder} onOpenTrash={() => handleMenuSelection('Trash')} />
      <div
        className={
          selectedVideo || linkedScreenshot || selectedScreenshot
            ? 'h-full max-lg:hidden'
            : 'h-full'
        }
      >
        <Menu selectedMenu={mediaMenu ?? selectedMenu} onSelectMenu={handleMenuSelection} />
      </div>
      <div className="flex-1 min-w-0 max-h-full overflow-auto">{renderContent()}</div>
    </div>
  );
}

export default function AppWrapper() {
  const [releaseNotes, setReleaseNotes] = useState<ReleaseNote[]>([]);

  return (
    <WebSocketProvider>
      <MigrationOverlay />
      <ScrollProvider>
        <SettingsProvider>
          <AppStateProvider>
            <ReleaseNotesContext.Provider value={{ releaseNotes, setReleaseNotes }}>
              <ModalProvider>
                <GeneralMessagesProvider>
                  <SegmentsProvider>
                    <DndProvider backend={HTML5Backend}>
                      <UploadProvider>
                        <ImportProvider>
                          <ContentMigrationProvider>
                            <ClippingProvider>
                              <AiHighlightsProvider>
                                <CompressionProvider>
                                  <UpdateProvider>
                                    <ObsDownloadProvider>
                                      <App />
                                    </ObsDownloadProvider>
                                  </UpdateProvider>
                                </CompressionProvider>
                              </AiHighlightsProvider>
                            </ClippingProvider>
                          </ContentMigrationProvider>
                        </ImportProvider>
                      </UploadProvider>
                    </DndProvider>
                  </SegmentsProvider>
                </GeneralMessagesProvider>
              </ModalProvider>
            </ReleaseNotesContext.Provider>
          </AppStateProvider>
        </SettingsProvider>
      </ScrollProvider>
    </WebSocketProvider>
  );
}
